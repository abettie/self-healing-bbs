import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle } from '@hono/aws-lambda';
import type { LambdaEvent } from '@hono/aws-lambda';
import { createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import { createApp } from './app';
import { createPostStore } from './post-store';
import { AppConfigError } from './settings';

const THREAD_ID = '019b6400-0000-7000-8000-000000000001';
const REPLY_ID = '019b6436-ee80-7000-8000-000000000002';
const NOW = '2026-12-28T01:00:00.000Z';

const taro = { token_use: 'access', sub: 'id-1', username: 'taro' };
const hanako = { token_use: 'access', sub: 'id-2', username: 'hanako' };
const admin = { token_use: 'access', sub: 'id-9', username: 'boss', 'cognito:groups': '[admin]' };

interface Input {
  Key?: Record<string, { S: string }>;
  Item?: Record<string, { S: string }>;
  ExclusiveStartKey?: Record<string, { S: string }>;
  ExpressionAttributeValues?: Record<string, { S: string }>;
  ConditionExpression?: string;
  UpdateExpression?: string;
  [key: string]: unknown;
}

interface Call {
  operation: string;
  input: Input;
}

type Respond = (call: Call) => object | undefined;

// このテストで扱う属性は、すべて文字列
const attributes = (item: Record<string, string>) =>
  Object.fromEntries(Object.entries(item).map(([key, value]) => [key, { S: value }]));

const failure = (name: string, extra: object = {}) => ({
  __type: `com.amazonaws.dynamodb.v20120810#${name}`,
  ...extra,
});

const conditionFailed = (item?: Record<string, string>) =>
  failure('ConditionalCheckFailedException', item && { Item: attributes(item) });

const cancelled = (...codes: string[]) =>
  failure('TransactionCanceledException', {
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

const conflict = failure('TransactionConflictException');

const meta = {
  pk: `THREAD#${THREAD_ID}`,
  sk: 'META',
  title: '題名',
  body: '本文',
  authorId: 'id-1',
  authorName: 'taro',
  createdAt: NOW,
  updatedAt: NOW,
};

const replyItem = {
  pk: `THREAD#${THREAD_ID}`,
  sk: `REPLY#${REPLY_ID}`,
  body: '返信',
  authorId: 'id-2',
  authorName: 'hanako',
  createdAt: NOW,
};

const setup = ({
  respond = () => ({}),
  getSettings = () => Promise.resolve({ titleMaxLength: 10, bodyMaxLength: 20 }),
  tableName = 'posts',
}: {
  respond?: Respond;
  getSettings?: () => Promise<{ titleMaxLength: number; bodyMaxLength: number }>;
  tableName?: string;
} = {}) => {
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
  const store = createPostStore({ client: DynamoDBDocumentClient.from(client), tableName });
  const app = createApp({ logger, getSettings, store });

  const request = async (
    method: string,
    path: string,
    {
      claims = taro,
      query = '',
      body,
      contentType = 'application/json',
    }: { claims?: object; query?: string; body?: unknown; contentType?: string } = {},
  ) => {
    const event = {
      version: '2.0',
      routeKey: 'ANY /api/{proxy+}',
      rawPath: path,
      rawQueryString: query,
      headers: { 'content-type': contentType },
      body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
      isBase64Encoded: false,
      requestContext: {
        requestId: 'api-req-1',
        domainName: 'example.com',
        http: { method, path },
        authorizer: { jwt: { claims, scopes: null } },
      },
    };
    const response = await handle(app)(event as unknown as LambdaEvent);
    return {
      status: response.statusCode,
      body: (response.body ? JSON.parse(response.body) : undefined) as Record<string, never>,
    };
  };

  return { request, calls };
};

const threadPath = `/api/threads/${THREAD_ID}`;
const replyPath = `${threadPath}/replies/${REPLY_ID}`;
const operations = (calls: Call[]) => calls.map(({ operation }) => operation);

let output: ReturnType<typeof captureOutput>;

beforeEach(() => {
  output = captureOutput();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('正常系', () => {
  test('一覧は新しい順に取り、nextCursor で続きを取れる', async () => {
    const gsi1sk = `${NOW}#${THREAD_ID}`;
    const lastKey = { pk: meta.pk, sk: 'META', gsi1pk: 'THREADS', gsi1sk };
    const { request, calls } = setup({
      respond: ({ input }) => ({
        Items: [attributes(meta)],
        ...(!input.ExclusiveStartKey && { LastEvaluatedKey: attributes(lastKey) }),
      }),
    });

    const first = await request('GET', '/api/threads');
    const cursor = `${NOW}_${THREAD_ID}`;

    expect(first).toEqual({
      status: 200,
      body: {
        threads: [
          {
            id: THREAD_ID,
            title: '題名',
            authorName: 'taro',
            createdAt: NOW,
            updatedAt: NOW,
            canDelete: true,
          },
        ],
        nextCursor: cursor,
      },
    });
    const second = await request('GET', '/api/threads', {
      query: `cursor=${encodeURIComponent(cursor)}`,
    });
    expect(second.body.nextCursor).toBeNull();
    expect(calls[0]!.input).toMatchObject({
      IndexName: 'gsi1',
      ScanIndexForward: false,
      Limit: 20,
    });
    expect(calls[1]!.input.ExclusiveStartKey).toEqual(attributes(lastKey));
  });

  test.each([
    ['本人', taro, true, false],
    ['他人', hanako, false, true],
    ['管理者', admin, true, true],
  ])('詳細の canDelete（%s）', async (_, claims, thread, reply) => {
    const { request } = setup({
      respond: ({ operation }) =>
        operation === 'GetItem' ? { Item: attributes(meta) } : { Items: [attributes(replyItem)] },
    });

    const response = await request('GET', threadPath, { claims });

    expect(response).toEqual({
      status: 200,
      body: {
        thread: {
          id: THREAD_ID,
          title: '題名',
          body: '本文',
          authorName: 'taro',
          createdAt: NOW,
          updatedAt: NOW,
          canDelete: thread,
        },
        replies: [
          {
            id: REPLY_ID,
            body: '返信',
            authorName: 'hanako',
            createdAt: NOW,
            canDelete: reply,
          },
        ],
        nextCursor: null,
      },
    });
  });

  test('返信の nextCursor で続きを取れる', async () => {
    const key = attributes({ pk: replyItem.pk, sk: replyItem.sk });
    const { request, calls } = setup({
      respond: ({ operation, input }) =>
        operation === 'GetItem'
          ? { Item: attributes(meta) }
          : { Items: [], ...(!input.ExclusiveStartKey && { LastEvaluatedKey: key }) },
    });

    const first = await request('GET', threadPath);
    expect(first.body.nextCursor).toBe(REPLY_ID);
    await request('GET', threadPath, { query: `cursor=${REPLY_ID}` });

    const queries = calls.filter(({ operation }) => operation === 'Query');
    expect(queries[1]!.input).toMatchObject({
      ExclusiveStartKey: key,
      ConsistentRead: true,
      Limit: 50,
    });
  });

  test.each([
    ['存在しない', {}],
    ['削除中の', { Item: attributes({ ...meta, deletedAt: NOW }) }],
  ])('%sスレッドの詳細は 404', async (_, result) => {
    const { request } = setup({
      respond: ({ operation }) => (operation === 'GetItem' ? result : { Items: [] }),
    });

    expect((await request('GET', threadPath)).status).toBe(404);
  });

  test('スレッドを作成する。題名は前後の空白を除き、本文はそのまま保存する', async () => {
    const { request, calls } = setup();

    const response = await request('POST', '/api/threads', {
      body: { title: '  題名 ', body: ' 本文\r\n\t', authorId: 'other' },
    });

    expect(response.status).toBe(201);
    expect(response.body.thread).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/) as string,
      title: '題名',
      body: ' 本文\r\n\t',
      authorName: 'taro',
      createdAt: expect.any(String) as string,
      updatedAt: expect.any(String) as string,
      canDelete: true,
    });
    const { id, createdAt } = response.body.thread as unknown as {
      id: string;
      createdAt: string;
    };
    expect(calls[0]!.input.Item).toMatchObject(
      attributes({
        pk: `THREAD#${id}`,
        sk: 'META',
        gsi1pk: 'THREADS',
        gsi1sk: `${createdAt}#${id}`,
        authorId: 'id-1',
      }),
    );
  });

  test('返信は、スレッドの更新と 1 つの transaction で送る', async () => {
    const { request, calls } = setup();

    const response = await request('POST', `${threadPath}/replies`, { body: { body: '返信' } });

    expect(response.status).toBe(201);
    expect(response.body.reply).toEqual({
      id: expect.any(String) as string,
      body: '返信',
      authorName: 'taro',
      createdAt: expect.any(String) as string,
      canDelete: true,
    });
    expect(operations(calls)).toEqual(['TransactWriteItems']);
    expect(calls[0]!.input.TransactItems).toMatchObject([
      { Put: { TableName: 'posts', Item: attributes({ pk: meta.pk, authorId: 'id-1' }) } },
      {
        Update: {
          Key: attributes({ pk: meta.pk, sk: 'META' }),
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deletedAt)',
          UpdateExpression: 'SET updatedAt = :now, gsi1sk = :gsi1sk',
        },
      },
    ]);
  });
});

describe('入力エラー', () => {
  const postThread = async (body: unknown, contentType?: string) => {
    const { request, calls } = setup();
    const response = await request('POST', '/api/threads', { body, contentType });
    return { response, calls };
  };
  const valid = { title: '題名', body: '本文' };

  test.each([
    ['題名がない', { body: '本文' }, '題名を入力してください'],
    ['題名が数値', { ...valid, title: 1 }, '題名を入力してください'],
    ['題名が空', { ...valid, title: '' }, '題名を入力してください'],
    ['題名が空白だけ', { ...valid, title: ' 　\n' }, '題名を入力してください'],
    ['題名が長い', { ...valid, title: 'あ'.repeat(11) }, '題名は 10 文字以内で入力してください'],
    ['題名に改行', { ...valid, title: 'a\nb' }, '題名に使用できない文字が含まれています'],
    ['題名に tab', { ...valid, title: 'a\tb' }, '題名に使用できない文字が含まれています'],
    [
      '題名に孤立 surrogate',
      { ...valid, title: 'a\ud800' },
      '題名に使用できない文字が含まれています',
    ],
    ['本文が空', { ...valid, body: '' }, '本文を入力してください'],
    ['本文が空白だけ', { ...valid, body: ' \n\t' }, '本文を入力してください'],
    ['本文が長い', { ...valid, body: 'a'.repeat(21) }, '本文は 20 文字以内で入力してください'],
    ['本文に制御文字', { ...valid, body: 'a\u0000' }, '本文に使用できない文字が含まれています'],
    [
      '本文に孤立 surrogate',
      { ...valid, body: '\udc00' },
      '本文に使用できない文字が含まれています',
    ],
    ['本文が配列', { ...valid, body: ['a'] }, '本文を入力してください'],
    ['body が配列', [], '入力内容に誤りがあります'],
    ['body が null', 'null', '入力内容に誤りがあります'],
    ['壊れた JSON', '{', '入力内容に誤りがあります'],
  ])('%sは 400', async (_, body, message) => {
    const { response, calls } = await postThread(body);

    expect(response).toMatchObject({
      status: 400,
      body: { error: { code: 'bad_request', message } },
    });
    expect(calls).toEqual([]);
  });

  test('Content-Type が違うと 400', async () => {
    const { response, calls } = await postThread(valid, 'text/plain');

    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test.each([
    ['上限ちょうど', { title: 'あ'.repeat(10), body: 'a'.repeat(20) }],
    ['絵文字は code point で数える', { title: '😀'.repeat(10), body: '😀'.repeat(20) }],
  ])('%s', async (_, body) => {
    expect((await postThread(body)).response.status).toBe(201);
  });

  test('返信の本文も検証する', async () => {
    const { request, calls } = setup();

    const response = await request('POST', `${threadPath}/replies`, { body: { body: ' ' } });

    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test.each([
    ['/api/threads', 'x'],
    ['/api/threads', ''],
    ['/api/threads', `${NOW}_x`],
    ['/api/threads', `yesterday_${THREAD_ID}`],
    ['/api/threads', `${NOW}_${THREAD_ID}_x`],
    [threadPath, 'x'],
  ])('%s の不正な cursor %j は 400', async (path, cursor) => {
    const { request, calls } = setup();

    const response = await request('GET', path, { query: `cursor=${encodeURIComponent(cursor)}` });

    expect(response).toMatchObject({
      status: 400,
      body: { error: { message: 'cursor が正しくありません' } },
    });
    expect(calls).toEqual([]);
  });

  test.each([
    ['GET', '/api/threads/abc'],
    ['DELETE', '/api/threads/abc'],
    ['POST', '/api/threads/abc/replies'],
    ['DELETE', `/api/threads/abc/replies/${REPLY_ID}`],
    ['DELETE', `${threadPath}/replies/abc`],
  ])('%s %s は 404', async (method, path) => {
    const { request, calls } = setup();

    const body = method === 'POST' ? { body: '返信' } : undefined;

    expect((await request(method, path, { body })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe('削除の権限', () => {
  test.each([
    ['スレッド', threadPath, meta],
    ['返信', replyPath, replyItem],
  ])('他人の%sは 403。条件に投稿者を入れる', async (_, path, item) => {
    const { request, calls } = setup({ respond: () => conditionFailed(item) });

    const response = await request('DELETE', path, { claims: { ...hanako, sub: 'id-3' } });

    expect(response.status).toBe(403);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({
      ConditionExpression: 'attribute_exists(pk) AND authorId = :sub',
      ExpressionAttributeValues: attributes({ ':sub': 'id-3' }),
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    });
  });

  test.each([
    ['存在しないスレッド', threadPath, undefined],
    ['削除中のスレッド', threadPath, { ...meta, deletedAt: NOW }],
    ['存在しない返信', replyPath, undefined],
  ])('%sは 404', async (_, path, item) => {
    const { request } = setup({ respond: () => conditionFailed(item) });

    expect((await request('DELETE', path, { claims: hanako })).status).toBe(404);
    expect(output.entries().filter(({ event }) => event === 'dynamodb_error')).toEqual([]);
  });

  test.each([
    ['スレッド', threadPath],
    ['返信', replyPath],
  ])('管理者は%sを投稿者の条件なしで削除できる', async (_, path) => {
    const { request, calls } = setup();

    expect((await request('DELETE', path, { claims: admin })).status).toBe(204);
    expect(calls[0]!.input.ConditionExpression).toBe('attribute_exists(pk)');
    expect(calls[0]!.input.ExpressionAttributeValues?.[':sub']).toBeUndefined();
  });
});

describe('競合', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
  });

  const failing = (times: number, error: object, target: string): Respond => {
    let count = 0;
    return ({ operation }) => (operation === target && count++ < times ? error : {});
  };
  const reply = { body: { body: '返信' } };

  test('返信は ID を作り直して再試行する', async () => {
    const { request, calls } = setup({
      respond: failing(2, cancelled('None', 'TransactionConflict'), 'TransactWriteItems'),
    });

    expect((await request('POST', `${threadPath}/replies`, reply)).status).toBe(201);

    const ids = calls.map(({ input }) => JSON.stringify(input.TransactItems));
    expect(new Set(ids).size).toBe(3);
  });

  test('3 回とも競合すると 500', async () => {
    const { request, calls } = setup({
      respond: () => cancelled('None', 'TransactionConflict'),
    });

    expect((await request('POST', `${threadPath}/replies`, reply)).status).toBe(500);
    expect(calls).toHaveLength(3);
    expect(output.entries().map(({ event }) => event)).toEqual(['request_failed']);
  });

  test.each([
    ['削除済み', cancelled('None', 'ConditionalCheckFailed'), 404],
    ['他の理由', cancelled('TransactionConflict', 'ValidationError'), 500],
  ])('%sの取り消しは再試行しない', async (_, error, status) => {
    const { request, calls } = setup({ respond: () => error });

    expect((await request('POST', `${threadPath}/replies`, reply)).status).toBe(status);
    expect(calls).toHaveLength(1);
  });

  test.each(['UpdateItem', 'DeleteItem'])('スレッドの削除の %s を再試行する', async (target) => {
    const { request, calls } = setup({ respond: failing(1, conflict, target) });

    expect((await request('DELETE', threadPath)).status).toBe(204);
    expect(operations(calls).filter((operation) => operation === target)).toHaveLength(2);
  });
});

describe('スレッドの削除', () => {
  const keys = [1, 2].map((n) => attributes({ pk: meta.pk, sk: `REPLY#${n}` }));
  const pages: Respond = ({ operation, input }) => {
    if (operation !== 'Query') return {};
    return input.ExclusiveStartKey
      ? { Items: [keys[1]] }
      : { Items: [keys[0]], LastEvaluatedKey: keys[0] };
  };

  test('非表示にしてから返信を全ページ消し、最後にスレッドを消す', async () => {
    const { request, calls } = setup({ respond: pages });

    expect(await request('DELETE', threadPath)).toEqual({ status: 204, body: undefined });

    expect(operations(calls)).toEqual([
      'UpdateItem',
      'Query',
      'DeleteItem',
      'Query',
      'DeleteItem',
      'DeleteItem',
    ]);
    expect(calls[0]!.input.UpdateExpression).toBe('SET deletedAt = :now REMOVE gsi1pk, gsi1sk');
    expect(calls[1]!.input).toMatchObject({
      ConsistentRead: true,
      ProjectionExpression: 'pk, sk',
      Limit: 50,
    });
    expect([calls[2], calls[4], calls[5]].map((call) => call!.input.Key)).toEqual([
      ...keys,
      attributes({ pk: meta.pk, sk: 'META' }),
    ]);
  });

  test('返信の削除に失敗したら、スレッドを消さず 500', async () => {
    const { request, calls } = setup({
      respond: (call) =>
        call.operation === 'DeleteItem' ? failure('AccessDeniedException') : pages(call),
    });

    expect((await request('DELETE', threadPath)).status).toBe(500);
    expect(operations(calls)).toEqual(['UpdateItem', 'Query', 'DeleteItem']);
  });
});

describe('失敗', () => {
  test('DynamoDB の失敗で、入力の値を log に出さず、特徴を出す', async () => {
    const { request } = setup({ respond: () => failure('AccessDeniedException') });

    const response = await request('POST', '/api/threads', {
      body: { title: 'ひみつ題', body: 'a@example.com' },
    });

    expect(response.status).toBe(500);
    expect(output.text()).not.toMatch(/ひみつ|example\.com/);
    expect(output.entries()).toMatchObject([
      { event: 'dynamodb_error', operation: 'PutItem' },
      {
        event: 'request_failed',
        input: { fields: { title: { length: 4 }, body: { length: 13 } } },
      },
    ]);
  });

  test('設定が不正なら投稿は 500、閲覧は 200', async () => {
    const { request, calls } = setup({
      getSettings: () => Promise.reject(new AppConfigError('Invalid application config')),
    });

    const body = { title: '題名', body: '本文' };
    expect((await request('POST', '/api/threads', { body })).status).toBe(500);
    expect((await request('POST', `${threadPath}/replies`, { body })).status).toBe(500);
    expect(calls).toEqual([]);
    expect((await request('GET', '/api/threads')).status).toBe(200);
  });

  test('table 名がなければ 500', async () => {
    const { request, calls } = setup({ tableName: '' });

    expect((await request('GET', '/api/threads')).status).toBe(500);
    expect(calls).toEqual([]);
  });
});
