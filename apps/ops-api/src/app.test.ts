import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle } from '@hono/aws-lambda';
import type { LambdaEvent } from '@hono/aws-lambda';
import { createIncidentAdminStore } from '@self-healing-bbs/incident-store';
import { createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import { createApp } from './app';

const ID = '019b6400-0000-7000-8000-000000000001';
const NOW = '2026-12-28T01:00:00.000Z';

const admin = { token_use: 'access', sub: 'id-9', username: 'boss', 'cognito:groups': '[admin]' };
const user = { token_use: 'access', sub: 'id-1', username: 'taro' };

type Attribute = Record<string, unknown>;

interface Input {
  Key?: Record<string, { S: string }>;
  ExclusiveStartKey?: Record<string, Attribute>;
  ExpressionAttributeValues?: Record<string, Attribute>;
  ExpressionAttributeNames?: Record<string, string>;
  ConditionExpression?: string;
  UpdateExpression?: string;
  [key: string]: unknown;
}

interface Call {
  operation: string;
  input: Input;
}

type Respond = (call: Call) => object | undefined;

const s = (value: string) => ({ S: value });
const n = (value: number) => ({ N: String(value) });

const failure = (name: string) => ({
  __type: `com.amazonaws.dynamodb.v20120810#${name}`,
  message: 'ひみつの内部の説明',
});

const metaItem = (extra: Record<string, Attribute> = {}) => ({
  pk: s(`INC#${ID}`),
  sk: s('META'),
  gsi1pk: s('INCIDENTS'),
  gsi1sk: s(`${NOW}#${ID}`),
  expiresAt: n(1),
  incidentId: s(ID),
  status: s('OPEN'),
  openedAt: s(NOW),
  alarmNames: { L: [s('a')] },
  investigation: s('PENDING'),
  ...extra,
});

const record = {
  incidentId: ID,
  status: 'OPEN',
  openedAt: NOW,
  alarmNames: ['a'],
  trigger: 'ALARM',
  investigation: 'PENDING',
};

const alarmItem = (at: string, state: string) => ({
  pk: s(`INC#${ID}`),
  sk: s(`ALARM#${at}#a`),
  expiresAt: n(1),
  alarmName: s('a'),
  state: s(state),
  at: s(at),
});

const report = {
  verdict: 'cause_unknown',
  confidence: 'low',
  summary: '概要',
  impact: '影響',
  cause: '原因',
  evidence: [],
  actions: [],
  checked: '範囲',
  unresolved: '',
  suspicious_instructions: false,
  sanitized: true,
};

const reportItem = {
  pk: s(`INC#${ID}`),
  sk: s('REPORT'),
  expiresAt: n(1),
  verdict: s(report.verdict),
  confidence: s(report.confidence),
  summary: s(report.summary),
  impact: s(report.impact),
  cause: s(report.cause),
  evidence: { L: [] },
  actions: { L: [] },
  checked: s(report.checked),
  unresolved: s(''),
  suspicious_instructions: { BOOL: false },
  sanitized: { BOOL: true },
};

const stepItem = (number: string) => ({
  pk: s(`INC#${ID}`),
  sk: s(`STEP#${number}`),
  expiresAt: n(1),
  tool: s('get_alarms'),
  input: s('{}'),
  output: s('ok'),
  isError: { BOOL: false },
  startedAt: s(NOW),
  durationMs: n(5),
});

const setup = ({
  respond = () => ({}),
  tableName = 'incidents',
}: { respond?: Respond; tableName?: string } = {}) => {
  const calls: Call[] = [];
  const client = new DynamoDBClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    maxAttempts: 1,
    requestHandler: {
      handle: (request: { headers: Record<string, string>; body: string }) => {
        const call = {
          operation: request.headers['x-amz-target']!.split('.')[1]!,
          input: JSON.parse(request.body) as Input,
        };
        calls.push(call);
        const body = respond(call) ?? {};
        return Promise.resolve({
          response: {
            statusCode: '__type' in body ? 400 : 200,
            headers: {},
            body: Buffer.from(JSON.stringify(body)),
          },
        });
      },
    },
  });
  const logger = createLogger('test');
  logDynamoDbErrors(client, logger);
  const store = createIncidentAdminStore({
    client: DynamoDBDocumentClient.from(client),
    tableName,
  });
  const app = createApp({ logger, store });

  const request = async (
    method: string,
    path: string,
    {
      claims = admin,
      query = '',
      body,
    }: { claims?: object | null; query?: string; body?: unknown } = {},
  ) => {
    const event = {
      version: '2.0',
      routeKey: 'ANY /api/ops/{proxy+}',
      rawPath: path,
      rawQueryString: query,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
      isBase64Encoded: false,
      requestContext: {
        requestId: 'api-req-1',
        domainName: 'example.com',
        http: { method, path },
        ...(claims && { authorizer: { jwt: { claims, scopes: null } } }),
      },
    };
    const response = await handle(app)(event as unknown as LambdaEvent);
    return { status: response.statusCode, body: JSON.parse(response.body) as unknown };
  };

  return { request, calls };
};

const detailPath = `/api/ops/incidents/${ID}`;
const errorOf = (status: number, code: string) => ({ status, body: { error: { code } } });

let output: ReturnType<typeof captureOutput>;

beforeEach(() => {
  output = captureOutput();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('認証と認可', () => {
  const routes = [
    ['GET', '/api/ops/incidents'],
    ['GET', detailPath],
    ['GET', `${detailPath}/steps`],
    ['GET', '/api/ops/investigation'],
    ['PUT', '/api/ops/investigation'],
    ['GET', '/api/ops/none'],
  ] as const;

  test.each([
    ['未認証', null, 401],
    ['ID token', { ...admin, token_use: 'id' }, 401],
    ['一般ユーザ', user, 403],
    ['administrators', { ...user, 'cognito:groups': '[administrators]' }, 403],
  ])('%sは、どの path でも拒否し、store を呼ばない', async (_, claims, status) => {
    const { request, calls } = setup();

    for (const [method, path] of routes) {
      const body = method === 'PUT' ? { enabled: false } : undefined;
      expect((await request(method, path, { claims, body })).status).toBe(status);
    }
    expect(calls).toEqual([]);
  });

  test('管理者でも、存在しない path は 404', async () => {
    const { request } = setup();

    expect(await request('GET', '/api/ops/none')).toMatchObject(errorOf(404, 'not_found'));
  });
});

describe('一覧', () => {
  const cursor = `${NOW}_${ID}`;

  test('新しい順に 20 件読み、key を返さず、cursor で続きを読む', async () => {
    const lastKey = {
      pk: s(`INC#${ID}`),
      sk: s('META'),
      gsi1pk: s('INCIDENTS'),
      gsi1sk: s(`${NOW}#${ID}`),
    };
    const { request, calls } = setup({
      respond: ({ input }) => ({
        Items: [metaItem()],
        ...(!input.ExclusiveStartKey && { LastEvaluatedKey: lastKey }),
      }),
    });

    expect(await request('GET', '/api/ops/incidents')).toStrictEqual({
      status: 200,
      body: { incidents: [record], nextCursor: cursor },
    });
    const second = await request('GET', '/api/ops/incidents', {
      query: `cursor=${encodeURIComponent(cursor)}`,
    });

    expect(second.body).toMatchObject({ nextCursor: null });
    expect(calls[0]!.input).toMatchObject({
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :pk',
      ExpressionAttributeValues: { ':pk': s('INCIDENTS') },
      ScanIndexForward: false,
      Limit: 20,
    });
    expect(calls[1]!.input.ExclusiveStartKey).toEqual(lastKey);
  });

  test.each(['', 'x', `${NOW}_x`, `yesterday_${ID}`, `${NOW}_${ID}_x`])(
    '不正な cursor %j は 400',
    async (value) => {
      const { request, calls } = setup();

      expect(
        await request('GET', '/api/ops/incidents', {
          query: `cursor=${encodeURIComponent(value)}`,
        }),
      ).toMatchObject(errorOf(400, 'bad_request'));
      expect(calls).toEqual([]);
    },
  );
});

describe('詳細', () => {
  const respond =
    (truncated: boolean): Respond =>
    ({ operation, input }) => {
      if (operation === 'GetItem') {
        return {
          Item:
            input.Key!.sk!.S === 'META'
              ? metaItem({ trigger: s('MANUAL'), costUsd: n(0.4), limit: s('COST') })
              : reportItem,
        };
      }
      return {
        Items: [alarmItem('2026-12-28T02:00:00.000Z', 'OK'), alarmItem(NOW, 'ALARM')],
        ...(truncated && { LastEvaluatedKey: { pk: s('x'), sk: s('y') } }),
      };
    };

  test.each([false, true])('履歴は古い順に返す（省略: %s）', async (truncated) => {
    const { request, calls } = setup({ respond: respond(truncated) });

    expect(await request('GET', detailPath)).toStrictEqual({
      status: 200,
      body: {
        incident: { ...record, trigger: 'MANUAL', costUsd: 0.4, limit: 'COST' },
        alarmEvents: [
          { alarmName: 'a', state: 'ALARM', at: NOW },
          { alarmName: 'a', state: 'OK', at: '2026-12-28T02:00:00.000Z' },
        ],
        alarmEventsTruncated: truncated,
        report,
      },
    });
    const meta = calls.find(({ input }) => input.Key?.sk?.S === 'META')!;
    expect(meta.input.ConsistentRead).toBe(true);
    expect(calls.find(({ operation }) => operation === 'Query')!.input).toMatchObject({
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': s(`INC#${ID}`), ':prefix': s('ALARM#') },
      ScanIndexForward: false,
      Limit: 100,
    });
  });

  test('報告がなければ null', async () => {
    const { request } = setup({
      respond: ({ input }) => (input.Key?.sk?.S === 'META' ? { Item: metaItem() } : {}),
    });

    expect((await request('GET', detailPath)).body).toMatchObject({
      report: null,
      alarmEvents: [],
    });
  });

  test('存在しなければ 404', async () => {
    const { request } = setup();

    expect(await request('GET', detailPath)).toMatchObject(errorOf(404, 'incident_not_found'));
  });

  test.each(['/api/ops/incidents/abc', '/api/ops/incidents/abc/steps'])(
    '%s は 404',
    async (path) => {
      const { request, calls } = setup();

      expect(await request('GET', path)).toMatchObject(errorOf(404, 'incident_not_found'));
      expect(calls).toEqual([]);
    },
  );
});

describe('調査の過程', () => {
  test('番号順に 20 件読み、cursor で続きを読む', async () => {
    const { request, calls } = setup({
      respond: ({ input }) => ({
        Items: [stepItem(input.ExclusiveStartKey ? '0021' : '0020')],
        ...(!input.ExclusiveStartKey && {
          LastEvaluatedKey: { pk: s(`INC#${ID}`), sk: s('STEP#0020') },
        }),
      }),
    });

    expect(await request('GET', `${detailPath}/steps`)).toStrictEqual({
      status: 200,
      body: {
        steps: [
          {
            number: 20,
            tool: 'get_alarms',
            input: '{}',
            output: 'ok',
            isError: false,
            startedAt: NOW,
            durationMs: 5,
          },
        ],
        nextCursor: '0020',
      },
    });
    const second = await request('GET', `${detailPath}/steps`, { query: 'cursor=0020' });

    expect(second.body).toMatchObject({ nextCursor: null });
    expect(calls[0]!.input).toMatchObject({
      ExpressionAttributeValues: { ':pk': s(`INC#${ID}`), ':prefix': s('STEP#') },
      Limit: 20,
    });
    expect(calls[1]!.input.ExclusiveStartKey).toEqual({ pk: s(`INC#${ID}`), sk: s('STEP#0020') });
  });

  test.each(['', '1', '00001', 'abcd'])('不正な cursor %j は 400', async (value) => {
    const { request, calls } = setup();

    expect((await request('GET', `${detailPath}/steps`, { query: `cursor=${value}` })).status).toBe(
      400,
    );
    expect(calls).toEqual([]);
  });
});

describe('自動調査の設定', () => {
  const path = '/api/ops/investigation';
  const saved = (enabled: boolean) => ({
    Attributes: {
      pk: s('SETTINGS'),
      sk: s('INVESTIGATION'),
      enabled: { BOOL: enabled },
      version: n(4),
      updatedAt: s(NOW),
      updatedBy: s('boss'),
    },
  });
  const setting = (enabled: boolean) => ({
    enabled,
    version: 4,
    updatedAt: NOW,
    updatedBy: 'boss',
  });

  test('一度も変更していなければ、無効で費用は 0', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    const { request, calls } = setup();

    expect(await request('GET', path)).toStrictEqual({
      status: 200,
      body: {
        setting: { enabled: false, version: null, updatedAt: null, updatedBy: null },
        usage: {
          month: '2026-12',
          spentUsd: 0,
          limitUsd: 5,
          perInvestigationUsd: 1,
          limitReached: false,
        },
      },
    });
    expect(calls.map(({ input }) => [input.Key, input.ConsistentRead])).toEqual([
      [{ pk: s('SETTINGS'), sk: s('INVESTIGATION') }, true],
      [{ pk: s('CONTROL'), sk: s('USAGE#2026-12') }, true],
    ]);
  });

  test('設定と今月の費用を返す', async () => {
    const { request } = setup({
      respond: ({ input }) =>
        input.Key!.pk!.S === 'SETTINGS'
          ? { Item: saved(true).Attributes }
          : { Item: { spentMicroUsd: n(4_100_000) } },
    });

    expect((await request('GET', path)).body).toMatchObject({
      setting: setting(true),
      usage: { spentUsd: 4.1, limitReached: true },
    });
  });

  test.each([
    [null, 'attribute_not_exists(#version)', undefined],
    [3, '#version = :expected', n(3)],
  ])('有効にするときは version %j を条件にする', async (version, condition, expected) => {
    const { request, calls } = setup({ respond: () => saved(true) });

    expect(await request('PUT', path, { body: { enabled: true, version } })).toStrictEqual({
      status: 200,
      body: { setting: setting(true) },
    });
    expect(calls.map(({ operation }) => operation)).toEqual(['UpdateItem']);
    expect(calls[0]!.input).toMatchObject({
      Key: { pk: s('SETTINGS'), sk: s('INVESTIGATION') },
      ConditionExpression: condition,
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':updatedBy': s('boss'), ':enabled': { BOOL: true } },
      ReturnValues: 'ALL_NEW',
    });
    expect(calls[0]!.input.UpdateExpression).toContain(
      '#version = if_not_exists(#version, :zero) + :one',
    );
    expect(calls[0]!.input.ExpressionAttributeValues![':expected']).toEqual(expected);
    expect(output.entries()).toContainEqual(
      expect.objectContaining({
        event: 'investigation_setting_changed',
        enabled: true,
        userId: 'id-9',
      }),
    );
  });

  test('無効にするときは条件を付けない', async () => {
    const { request, calls } = setup({ respond: () => saved(false) });

    expect((await request('PUT', path, { body: { enabled: false } })).body).toEqual({
      setting: setting(false),
    });
    expect(calls[0]!.input.ConditionExpression).toBeUndefined();
  });

  test('競合は 409', async () => {
    const { request } = setup({ respond: () => failure('ConditionalCheckFailedException') });

    expect(await request('PUT', path, { body: { enabled: true, version: 1 } })).toMatchObject(
      errorOf(409, 'conflict'),
    );
    expect(output.entries().map(({ event }) => event)).not.toContain(
      'investigation_setting_changed',
    );
  });

  test.each([
    ['version がない', { enabled: true }],
    ['version が文字列', { enabled: true, version: '1' }],
    ['version が 0', { enabled: true, version: 0 }],
    ['enabled が文字列', { enabled: 'false' }],
    ['余分な項目', { enabled: false, updatedBy: 'other' }],
    ['無効にするのに version', { enabled: false, version: 1 }],
    ['壊れた JSON', '{'],
  ])('%sは 400', async (_, body) => {
    const { request, calls } = setup();

    expect((await request('PUT', path, { body })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe('失敗', () => {
  test.each([
    ['GET', '/api/ops/incidents'],
    ['GET', detailPath],
    ['GET', `${detailPath}/steps`],
    ['GET', '/api/ops/investigation'],
    ['PUT', '/api/ops/investigation'],
  ])('DynamoDB の失敗で %s %s は 500 にし、内容を出さない', async (method, path) => {
    const { request } = setup({ respond: () => failure('AccessDeniedException') });

    const body = method === 'PUT' ? { enabled: false } : undefined;
    const response = await request(method, path, { body });

    expect(response).toMatchObject(errorOf(500, 'internal_error'));
    expect(JSON.stringify(response.body)).not.toContain('ひみつ');
    expect(output.entries().map(({ event }) => event)).toContain('dynamodb_error');
  });

  test('table 名がなければ 500', async () => {
    const { request, calls } = setup({ tableName: '' });

    expect((await request('GET', '/api/ops/incidents')).status).toBe(500);
    expect(calls).toEqual([]);
  });
});
