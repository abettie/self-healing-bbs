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
  TransactItems?: { Put?: Write; Update?: Write; Delete?: Write }[];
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
    sleep: () => Promise.resolve(),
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

    await expect(store.load(NOW)).resolves.toStrictEqual({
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
      monthlyLimitReached: false,
    });
    expect(calls.map(({ input }) => input.ConsistentRead)).toEqual([true, true, true]);
    expect(calls[1]!.input.Key).toEqual({ pk: { S: 'SETTINGS' }, sk: { S: 'INVESTIGATION' } });
    expect(calls[2]!.input.Key).toEqual({ pk: { S: 'CONTROL' }, sk: { S: 'USAGE#2026-12' } });
  });

  test.each([{}, { Item: { enabled: { S: 'true' } } }])(
    '設定が true でなければ無効にする（%j）',
    async (settings) => {
      const { store } = setup(({ input }) => (input.Key!.pk!.S === 'SETTINGS' ? settings : {}));
      await expect(store.load(NOW)).resolves.toEqual({
        latest: undefined,
        investigationEnabled: false,
        monthlyLimitReached: false,
      });
    },
  );
});

describe('commit', () => {
  test('状態、履歴、引き渡しを 1 つの transaction で書く', async () => {
    const { store, calls } = setup();

    await store.commit(change, undefined, NOW);

    expect(calls.map(({ operation }) => operation)).toEqual(['TransactWriteItems']);
    const [latest, meta, history, ...rest] = calls[0]!.input.TransactItems!;
    const tasks = rest.slice(0, -1);
    expect(rest.at(-1)!.Put!.Item).toMatchObject({
      pk: { S: 'CONTROL' },
      sk: { S: 'ACTIVE#inc-1' },
      incidentId: { S: 'inc-1' },
      deadline: { N: String(NOW.getTime() + 15 * 60_000) },
      expiresAt: { N: String(EPOCH + 7 * DAY) },
    });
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

test.each([
  [4_000_000, false],
  [4_000_001, true],
])('月の費用が %d なら、上限に達したかは %s', async (spent, reached) => {
  const { store } = setup(({ input }) =>
    input.Key!.sk!.S!.startsWith('USAGE#') ? { Item: { spentMicroUsd: { N: String(spent) } } } : {},
  );
  await expect(store.load(NOW)).resolves.toMatchObject({ monthlyLimitReached: reached });
});

const metaItem = (investigation: string) => ({
  pk: { S: 'INC#inc-1' },
  sk: { S: 'META' },
  incidentId: { S: 'inc-1' },
  status: { S: 'OPEN' },
  openedAt: { S: NOW.toISOString() },
  alarmNames: { L: [{ S: 'a' }] },
  investigation: { S: investigation },
});

const isTransaction = ({ operation }: Call) => operation === 'TransactWriteItems';
const keyOf = (write: Write | undefined) => (write?.Key ?? write?.Item)?.sk?.S;

describe('failAbandoned', () => {
  const active = (deadline: number) => ({
    Items: [{ incidentId: { S: 'inc-1' }, deadline: { N: String(deadline) } }],
  });
  const respond =
    (investigation: string, deadline = NOW.getTime() - 1, failed?: object) =>
    (call: Call) => {
      if (call.operation === 'Query') return active(deadline);
      if (call.operation === 'GetItem') return { Item: metaItem(investigation) };
      return isTransaction(call) ? failed : {};
    };

  test('期限の前なら何もしない', async () => {
    const { store, calls } = setup(respond('PENDING', NOW.getTime()));
    await expect(store.failAbandoned(NOW)).resolves.toEqual([]);
    expect(calls.map(({ operation }) => operation)).toEqual(['Query']);
  });

  test('始まらなかった調査は FAILED にして、通知を依頼する', async () => {
    const { store, calls } = setup(respond('PENDING'));

    await expect(store.failAbandoned(NOW)).resolves.toEqual([
      { incidentId: 'inc-1', previous: 'PENDING' },
    ]);

    const [meta, activeDelete, task] = calls.find(isTransaction)!.input.TransactItems!;
    expect(meta!.Update).toMatchObject({
      ConditionExpression: '#investigation = :previous',
      ExpressionAttributeValues: {
        ':previous': { S: 'PENDING' },
        ':investigation': { S: 'FAILED' },
        ':failureReason': { S: 'ABANDONED' },
        ':investigationFinishedAt': { S: NOW.toISOString() },
      },
    });
    expect(keyOf(activeDelete!.Delete)).toBe('ACTIVE#inc-1');
    expect(task!.Put!.Item).toMatchObject({ kind: { S: 'INVESTIGATION_FAILED' } });
    expect(calls.filter(({ operation }) => operation === 'GetItem')[0]!.input.ConsistentRead).toBe(
      true,
    );
  });

  test('実行中のまま期限を過ぎた調査は、通知を依頼しない', async () => {
    const { store, calls } = setup(respond('RUNNING'));

    await expect(store.failAbandoned(NOW)).resolves.toEqual([
      { incidentId: 'inc-1', previous: 'RUNNING' },
    ]);
    expect(calls.find(isTransaction)!.input.TransactItems).toHaveLength(2);
  });

  test('終わっていれば期限だけを消す', async () => {
    const { store, calls } = setup(respond('COMPLETED'));

    await expect(store.failAbandoned(NOW)).resolves.toEqual([]);
    expect(calls.at(-1)!.operation).toBe('DeleteItem');
    expect(calls.some(isTransaction)).toBe(false);
  });

  test('競合したら次回に任せる', async () => {
    const { store } = setup(
      respond('PENDING', undefined, cancelled('ConditionalCheckFailed', 'None', 'None')),
    );
    await expect(store.failAbandoned(NOW)).resolves.toEqual([]);
  });
});

describe('startInvestigation と startManual', () => {
  const start = { incidentId: 'inc-1', model: 'claude-opus-5-6', now: NOW };

  test('開始、予約、期限を 1 つの transaction で書く', async () => {
    const { store, calls } = setup();

    await expect(store.startInvestigation(start)).resolves.toBe('STARTED');

    const [meta, usage, active] = calls[0]!.input.TransactItems!;
    expect(meta!.Update).toMatchObject({
      ConditionExpression: '#investigation = :previous',
      ExpressionAttributeValues: {
        ':previous': { S: 'PENDING' },
        ':investigation': { S: 'RUNNING' },
      },
    });
    expect(usage!.Update).toMatchObject({
      Key: { sk: { S: 'USAGE#2026-12' } },
      UpdateExpression: 'ADD spentMicroUsd :reserve',
      ConditionExpression: 'attribute_not_exists(spentMicroUsd) OR spentMicroUsd <= :available',
      ExpressionAttributeValues: {
        ':reserve': { N: '1000000' },
        ':available': { N: '4000000' },
      },
    });
    expect(active!.Put!.Item!.deadline).toEqual({ N: String(NOW.getTime() + 15 * 60_000) });
  });

  test.each([
    [['ConditionalCheckFailed', 'None', 'None'], 'DUPLICATE'],
    [['None', 'ConditionalCheckFailed', 'None'], 'MONTHLY_LIMIT'],
    [['ConditionalCheckFailed', 'ConditionalCheckFailed', 'None'], 'DUPLICATE'],
  ])('取り消し理由が %j なら %s', async (codes, result) => {
    const { store } = setup(() => cancelled(...codes));
    await expect(store.startInvestigation(start)).resolves.toBe(result);
    await expect(store.startManual(start)).resolves.toBe(result);
  });

  test('transaction の競合はやり直し、続けば ConflictError', async () => {
    let count = 0;
    const once = setup(() =>
      (count += 1) === 1 ? cancelled('None', 'TransactionConflict', 'None') : {},
    );
    await expect(once.store.startInvestigation(start)).resolves.toBe('STARTED');
    expect(once.calls).toHaveLength(2);

    const always = setup(() => cancelled('TransactionConflict', 'None', 'None'));
    await expect(always.store.startInvestigation(start)).rejects.toBeInstanceOf(ConflictError);
    expect(always.calls).toHaveLength(5);
  });

  test('手動は META を新しく作り、LATEST を変えない', async () => {
    const { store, calls } = setup();

    await store.startManual(start);

    const items = calls[0]!.input.TransactItems!;
    expect(items[0]!.Put!.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(items[0]!.Put!.Item).toMatchObject({
      status: { S: 'RESOLVED' },
      trigger: { S: 'MANUAL' },
      investigation: { S: 'RUNNING' },
      openedAt: { S: NOW.toISOString() },
      resolvedAt: { S: NOW.toISOString() },
      alarmNames: { L: [] },
      gsi1pk: { S: 'INCIDENTS' },
      expiresAt: { N: String(EPOCH + 90 * DAY) },
    });
    expect(items.map((item) => keyOf(item.Put ?? item.Update))).not.toContain('LATEST');
  });
});

describe('skipInvestigation', () => {
  const skip = { incident, reason: 'MONTHLY_LIMIT' as const, now: NOW };

  test('SKIPPED、期限の削除、通知の依頼をまとめて書く', async () => {
    const { store, calls } = setup();

    await expect(store.skipInvestigation(skip)).resolves.toBe(true);

    const [meta, active, task] = calls[0]!.input.TransactItems!;
    expect(meta!.Update!.ExpressionAttributeValues).toMatchObject({
      ':previous': { S: 'PENDING' },
      ':investigation': { S: 'SKIPPED' },
      ':skipReason': { S: 'MONTHLY_LIMIT' },
    });
    expect(keyOf(active!.Delete)).toBe('ACTIVE#inc-1');
    expect(task!.Put!.Item).toMatchObject({
      kind: { S: 'INVESTIGATION_SKIPPED' },
      incident: { M: { skipReason: { S: 'MONTHLY_LIMIT' } } },
    });
  });

  test('すでに PENDING でなければ false', async () => {
    const { store } = setup(() => cancelled('ConditionalCheckFailed', 'None', 'None'));
    await expect(store.skipInvestigation(skip)).resolves.toBe(false);
  });
});

test('addSteps は 4 桁の連番で書く', async () => {
  const { store, calls } = setup();
  const step = {
    tool: 'get_alarms',
    input: '{}',
    output: '{}',
    isError: false,
    startedAt: NOW.toISOString(),
    durationMs: 1,
  };

  await store.addSteps('inc-1', 9, [step, step], NOW);

  expect(calls.map(({ input }) => input.Item!.sk!.S)).toEqual(['STEP#0009', 'STEP#0010']);
  expect(calls[0]!.input.Item!.expiresAt).toEqual({ N: String(EPOCH + 90 * DAY) });
});

describe('finishInvestigation', () => {
  const finish = {
    incidentId: 'inc-1',
    startedAt: new Date('2026-11-30T23:59:00.000Z'),
    outcome: 'PARTIAL' as const,
    costMicroUsd: 400_000,
    limit: 'COST' as const,
    report: {
      verdict: 'cause_unknown' as const,
      confidence: 'none' as const,
      summary: 's',
      impact: 'i',
      cause: 'c',
      evidence: [],
      actions: [
        {
          kind: 'check' as const,
          target: null,
          value: null,
          detail: 'd',
          procedure: [],
          command: null,
        },
      ],
      checked: 'c',
      unresolved: 'u',
      suspicious_instructions: false,
      sanitized: false,
    },
    now: NOW,
  };

  test('状態、報告、予約した月の精算、期限の削除をまとめて書く', async () => {
    const { store, calls } = setup();

    await store.finishInvestigation(finish);

    const [meta, report, usage, active] = calls[0]!.input.TransactItems!;
    expect(meta!.Update!.ConditionExpression).toBe('#investigation = :previous');
    expect(meta!.Update!.ExpressionAttributeNames!['#limit']).toBe('limit');
    expect(meta!.Update!.ExpressionAttributeValues).toMatchObject({
      ':previous': { S: 'RUNNING' },
      ':investigation': { S: 'PARTIAL' },
      ':costUsd': { N: '0.4' },
      ':limit': { S: 'COST' },
    });
    expect(report!.Put!.Item).toMatchObject({ sk: { S: 'REPORT' }, summary: { S: 's' } });
    expect(usage!.Update).toMatchObject({
      Key: { sk: { S: 'USAGE#2026-11' } },
      ExpressionAttributeValues: { ':difference': { N: '-600000' } },
    });
    expect(keyOf(active!.Delete)).toBe('ACTIVE#inc-1');
  });

  test('RUNNING でなければ ConflictError', async () => {
    const { store } = setup(() => cancelled('ConditionalCheckFailed', 'None', 'None'));
    await expect(
      store.finishInvestigation({ ...finish, report: undefined }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
