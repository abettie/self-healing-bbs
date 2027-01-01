import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, test } from 'vitest';
import { ConflictError, createIncidentStore } from './incident-store';
import type { Change, Incident } from './types';

const NOW = new Date('2026-12-28T01:00:00.000Z');
const EPOCH = NOW.getTime() / 1000;
const DAY = 86_400;

type Attribute = { S?: string; N?: string };

interface Write {
  Item?: Record<string, Attribute>;
  Key?: Record<string, Attribute>;
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, Attribute>;
}

interface Input extends Write {
  TransactItems?: { Put?: Write; Update?: Write }[];
  ExclusiveStartKey?: unknown;
  ConsistentRead?: boolean;
}

interface Call {
  operation: string;
  input: Input;
}

const failure = (name: string, extra: object = {}) => ({
  __type: `com.amazonaws.dynamodb.v20120810#${name}`,
  ...extra,
});

const cancelled = (...codes: string[]) =>
  failure('TransactionCanceledException', {
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

const setup = (respond: (call: Call) => object | undefined = () => ({})) => {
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
  const store = createIncidentStore({
    client: DynamoDBDocumentClient.from(client),
    tableName: 'incidents',
  });
  return { store, calls };
};

const incident: Incident = {
  incidentId: 'inc-1',
  status: 'OPEN',
  openedAt: NOW.toISOString(),
  alarmNames: ['a'],
  resolvedAt: undefined,
  resolution: undefined,
  skipReason: undefined,
};

const change: Change = {
  incident,
  isNew: true,
  tasks: ['OPENED', 'INVESTIGATE'],
  history: [{ alarmName: 'a', state: 'ALARM', at: NOW.toISOString() }],
};

describe('load', () => {
  test('最新のインシデントと設定を、強い整合性で読む', async () => {
    const { store, calls } = setup(({ input }) =>
      input.Key!.sk!.S === 'LATEST'
        ? {
            Item: {
              pk: { S: 'CONTROL' },
              sk: { S: 'LATEST' },
              incidentId: { S: 'inc-1' },
              status: { S: 'OPEN' },
              openedAt: { S: NOW.toISOString() },
              alarmNames: { L: [{ S: 'a' }] },
              version: { N: '3' },
            },
          }
        : { Item: { enabled: { BOOL: true } } },
    );

    await expect(store.load()).resolves.toStrictEqual({
      latest: {
        incident: {
          incidentId: 'inc-1',
          status: 'OPEN',
          openedAt: NOW.toISOString(),
          alarmNames: ['a'],
        },
        version: 3,
      },
      investigationEnabled: true,
    });
    expect(calls.map(({ input }) => input.ConsistentRead)).toEqual([true, true]);
  });

  test.each([{}, { Item: { enabled: { S: 'true' } } }])(
    '設定が true でなければ無効にする（%j）',
    async (settings) => {
      const { store } = setup(({ input }) => (input.Key!.sk!.S === 'SETTINGS' ? settings : {}));
      await expect(store.load()).resolves.toEqual({
        latest: undefined,
        investigationEnabled: false,
      });
    },
  );
});

describe('commit', () => {
  test('状態、履歴、引き渡しを 1 つの transaction で書く', async () => {
    const { store, calls } = setup();

    await store.commit(change, undefined, NOW);

    expect(calls.map(({ operation }) => operation)).toEqual(['TransactWriteItems']);
    const [latest, meta, history, ...tasks] = calls[0]!.input.TransactItems!;
    expect(latest!.Put!.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(latest!.Put!.Item!.version).toEqual({ N: '1' });
    expect(Object.keys(latest!.Put!.Item!)).not.toContain('resolvedAt');
    expect(meta!.Update!.UpdateExpression).toContain('#status = :status');
    expect(meta!.Update!.UpdateExpression).toContain('REMOVE #resolvedAt, #resolution');
    expect(meta!.Update!.ExpressionAttributeNames!['#status']).toBe('status');
    expect(meta!.Update!.ExpressionAttributeValues).toMatchObject({
      ':investigation': { S: 'PENDING' },
      ':gsi1pk': { S: 'INCIDENTS' },
      ':gsi1sk': { S: `${NOW.toISOString()}#inc-1` },
      ':expiresAt': { N: String(EPOCH + 90 * DAY) },
    });
    expect(Object.keys(meta!.Update!.ExpressionAttributeValues!)).not.toContain(':skipReason');
    expect(history!.Put!.Item).toMatchObject({
      sk: { S: `ALARM#${NOW.toISOString()}#a` },
      expiresAt: { N: String(EPOCH + 90 * DAY) },
    });
    expect(tasks.map((task) => task.Put!.Item!.kind!.S)).toEqual(['OPENED', 'INVESTIGATE']);
    const ids = tasks.map((task) => task.Put!.Item!.sk!.S!);
    expect(ids).toEqual([...ids].sort());
    expect(tasks[0]!.Put!.Item).toMatchObject({
      createdAt: { S: NOW.toISOString() },
      expiresAt: { N: String(EPOCH + DAY) },
    });
  });

  test('2 回目以降は version を条件にし、調査の状態は書き換えない', async () => {
    const { store, calls } = setup();
    const resolved: Incident = {
      ...incident,
      status: 'RESOLVED',
      resolvedAt: NOW.toISOString(),
      resolution: 'RECOVERED',
      skipReason: 'DISABLED',
    };

    await store.commit({ incident: resolved, isNew: false, tasks: [], history: [] }, 4, NOW);

    const [latest, meta] = calls[0]!.input.TransactItems!;
    expect(latest!.Put).toMatchObject({
      ConditionExpression: '#version = :previous',
      ExpressionAttributeValues: { ':previous': { N: '4' } },
      Item: { version: { N: '5' } },
    });
    expect(meta!.Update!.UpdateExpression).not.toContain('REMOVE');
    expect(meta!.Update!.UpdateExpression).not.toContain('investigation');
    expect(meta!.Update!.UpdateExpression).not.toContain('skipReason');
  });

  test('調査しないインシデントは SKIPPED と理由を書く', async () => {
    const { store, calls } = setup();

    await store.commit(
      { ...change, incident: { ...incident, skipReason: 'DISABLED' } },
      undefined,
      NOW,
    );

    expect(calls[0]!.input.TransactItems![1]!.Update!.ExpressionAttributeValues).toMatchObject({
      ':investigation': { S: 'SKIPPED' },
      ':skipReason': { S: 'DISABLED' },
    });
  });

  test.each(['ConditionalCheckFailed', 'TransactionConflict'])(
    '取り消し理由が %s なら ConflictError にする',
    async (code) => {
      const { store } = setup(() => cancelled(code, 'None'));
      await expect(store.commit(change, 1, NOW)).rejects.toBeInstanceOf(ConflictError);
    },
  );

  test('他の失敗はそのまま投げる', async () => {
    const { store } = setup(() => cancelled('ValidationError'));
    await expect(store.commit(change, 1, NOW)).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
  });
});

test('addHistory は条件を付けずに書く', async () => {
  const { store, calls } = setup();

  await store.addHistory('inc-1', change.history[0]!, NOW);

  expect(calls[0]!.operation).toBe('PutItem');
  expect(calls[0]!.input.ConditionExpression).toBeUndefined();
  expect(calls[0]!.input.Item!.pk).toEqual({ S: 'INC#inc-1' });
});

test('addHistory が transaction と競合したら ConflictError にする', async () => {
  const { store } = setup(() => failure('TransactionConflictException'));
  await expect(store.addHistory('inc-1', change.history[0]!, NOW)).rejects.toBeInstanceOf(
    ConflictError,
  );
});

test('引き渡しは最後の page まで読む', async () => {
  const item = (taskId: string) => ({
    taskId: { S: taskId },
    kind: { S: 'OPENED' },
    createdAt: { S: NOW.toISOString() },
  });
  const { store, calls } = setup(({ input }) =>
    input.ExclusiveStartKey
      ? { Items: [item('2')] }
      : { Items: [item('1')], LastEvaluatedKey: { pk: { S: 'CONTROL' } } },
  );

  const tasks = await store.listTasks();

  expect(tasks.map(({ taskId }) => taskId)).toEqual(['1', '2']);
  expect(tasks[0]!.createdAt).toBe(NOW.toISOString());
  expect(calls.map(({ input }) => input.ConsistentRead)).toEqual([true, true]);
});

describe('claimTask', () => {
  test('lease が切れているときだけ確保する', async () => {
    const { store, calls } = setup();

    await expect(store.claimTask('1', NOW)).resolves.toBe(true);

    expect(calls[0]!.input).toMatchObject({
      Key: { sk: { S: 'TASK#1' } },
      ConditionExpression:
        'attribute_exists(pk) AND (attribute_not_exists(leaseUntil) OR leaseUntil < :now)',
      ExpressionAttributeValues: {
        ':lease': { N: String(NOW.getTime() + 45_000) },
        ':now': { N: String(NOW.getTime()) },
      },
    });
  });

  test('条件が成り立たなければ false を返す', async () => {
    const { store } = setup(() => failure('ConditionalCheckFailedException'));
    await expect(store.claimTask('1', NOW)).resolves.toBe(false);
  });
});

test('completeTask は引き渡しを消す', async () => {
  const { store, calls } = setup();

  await store.completeTask('1');

  expect(calls[0]).toMatchObject({
    operation: 'DeleteItem',
    input: { Key: { pk: { S: 'CONTROL' }, sk: { S: 'TASK#1' } } },
  });
});
