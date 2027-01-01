import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, describe, expect, type Mock, test, vi } from 'vitest';
import { createToolClients } from './clients';
import { createInvestigationTools, skippedRecord, toToolResult } from './execute';
import { parseTargets } from './targets';
import {
  ACCOUNT,
  ALL_CALLS,
  COMMIT_A,
  NOW,
  RANGE,
  SEARCH,
  SECRETS,
  awsError,
  fakeClients,
  setup,
  targets,
} from './test-support';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('記録を tool_result に変換できる', async () => {
  const { call } = setup();
  const { record } = await call('get_alarms', {});

  expect(record).toMatchObject({
    toolUseId: 'toolu_1',
    tool: 'get_alarms',
    input: '{}',
    isError: false,
    startedAt: new Date(NOW).toISOString(),
    durationMs: 0,
  });
  expect(toToolResult(record)).toEqual({
    type: 'tool_result',
    tool_use_id: 'toolu_1',
    content: record.output,
    is_error: false,
  });
});

test('実行しなかった呼び出しの記録も、秘密情報を除く', () => {
  const call = {
    id: 'toolu_1',
    name: 'get_alarms',
    input: { password: 'SECRET-password', note: `${SECRETS.email} ${SECRETS.account}` },
  };

  const record = skippedRecord(call, '実行していません', new Date(NOW));

  expect(record).toEqual({
    toolUseId: 'toolu_1',
    tool: 'get_alarms',
    input: '{"password":"[REDACTED]","note":"[REDACTED] [ACCOUNT]"}',
    output: '{"ok":false,"error":{"code":"not_executed","message":"実行していません"}}',
    isError: true,
    startedAt: new Date(NOW).toISOString(),
    durationMs: 0,
  });
});

describe('失敗', () => {
  test('AWS の例外は名前だけを返す', async () => {
    const { call } = setup({
      DescribeAlarmsCommand: () => {
        throw awsError('AccessDeniedException');
      },
    });
    const { record, output } = await call('get_alarms', {});

    expect(record.isError).toBe(true);
    expect(output.error).toEqual({
      code: 'aws_error',
      message: expect.any(String) as string,
      aws_error: 'AccessDeniedException',
    });
    expect(record.output).not.toContain(ACCOUNT);
  });

  test.each([
    ['timeout', Object.assign(new Error('x'), { name: 'TimeoutError' })],
    ['internal_error', new TypeError(`bug ${ACCOUNT}`)],
    ['aws_error', awsError(`bad name ${ACCOUNT}`)],
  ])('%s', async (code, error) => {
    const { call } = setup({
      DescribeAlarmsCommand: () => {
        throw error;
      },
    });
    const { record, output } = await call('get_alarms', {});

    expect(output.error!.code).toBe(code);
    expect(record.output).not.toContain(ACCOUNT);
  });

  test('未知の tool', async () => {
    const { call, sent } = setup();
    const { output } = await call('delete_everything', undefined);

    expect(output.error!.code).toBe('unknown_tool');
    expect(sent).toEqual([]);
  });

  test('記録できない入力でも落ちない', async () => {
    const { call } = setup();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect((await call('get_alarms', circular)).record.input).toBe('{"self":"[Circular]"}');
    expect((await call('get_alarms', undefined)).record.input).toBe('null');
    expect((await call('get_alarms', { n: 1n })).record.isError).toBe(true);
    const long = await call('get_alarms', { a: 'x'.repeat(900), b: 'y'.repeat(900), c: ['z'] });
    const longer = await call(
      'get_alarms',
      Array.from({ length: 10 }, () => 'x'.repeat(900)),
    );
    expect(long.record.input.length).toBeLessThanOrEqual(2000);
    expect(longer.record.input).toHaveLength(2000);
  });

  const injections: [string, unknown][] = [
    ['search_logs', { ...SEARCH, filter: 'request', request_id: 'abcdefgh"' }],
    ['search_logs', { ...SEARCH, filter: 'request', request_id: '*abcdefgh' }],
    ['search_logs', { ...SEARCH, filter: 'request', request_id: 'abcdefgh }' }],
    ['search_logs', { ...SEARCH, filter: 'request', request_id: 'a..b' }],
    ['search_logs', { ...SEARCH, filter: 'request', request_id: null }],
    ['search_logs', { ...SEARCH, request_id: 'abcdefgh' }],
    ['search_logs', { ...SEARCH, source: '/aws/lambda/other' }],
    ['search_logs', { ...SEARCH, filterPattern: '*' }],
    ['search_logs', { ...SEARCH, limit: 21 }],
    ['search_logs', { ...SEARCH, start_time: '2027-01-01T11:00:00+09:00' }],
    ['search_logs', { ...SEARCH, start_time: '2026-12-01T00:00:00Z' }],
    ['search_logs', { ...SEARCH, start_time: '2026-12-30T00:00:00Z' }],
    ['search_logs', { ...SEARCH, start_time: '2027-01-01T13:00:00Z' }],
    ['get_metrics', { metrics: ['CPUUtilization'], ...RANGE }],
    ['get_metrics', { metrics: [], ...RANGE }],
    ['get_lambda_config', { function: `arn:aws:lambda:x:${ACCOUNT}:function:other` }],
    ['get_deploy_history', { app: '../secret' }],
    ['list_config_changes', { area: 'lambda', start_time: '2026-09-01T00:00:00Z', end_time: null }],
    ['list_config_changes', { area: 'lambda', start_time: '2026-12-20T00:00:00Z', end_time: null }],
    ['list_source_files', { commit: '../secret', area: 'infra' }],
    ['read_source_file', { commit: COMMIT_A, path: 'a', start_line: 0, line_count: null }],
    ['read_source_file', { commit: COMMIT_A, path: 'a', start_line: null, line_count: 201 }],
    [
      'read_source_file',
      { commit: COMMIT_A, path: 'a'.repeat(201), start_line: null, line_count: null },
    ],
  ];

  test.each(injections)('%s の不正な入力は AWS を呼ばずに拒否する（%o）', async (name, input) => {
    const { call, sent } = setup();
    const { output } = await call(name, input);

    expect(output.error!.code).toBe('invalid_input');
    expect(sent).toEqual([]);
  });
});

describe('時間の上限と中断', () => {
  const hang = () => new Promise(() => {});

  test.each([
    ['get_alarms', {}, 20_000],
    ['list_config_changes', { area: 'lambda', ...RANGE }, 40_000],
  ])('%s は SDK が止まらなくても戻る', async (name, input, limit) => {
    vi.useFakeTimers({ now: NOW });
    const { call } = setup({ DescribeAlarmsCommand: hang, LookupEventsCommand: hang });
    let done = false;
    const result = call(name, input).finally(() => (done = true));

    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).output.error!.code).toBe('timeout');
  });

  test('止まった CloudTrail の呼び出しの後も、次の呼び出しは進む', async () => {
    vi.useFakeTimers({ now: NOW });
    let calls = 0;
    const { call } = setup({
      LookupEventsCommand: () => (++calls === 1 ? hang() : { Events: [] }),
    });
    const input = { area: 'lambda', ...RANGE };
    const first = call('list_config_changes', input);
    await vi.advanceTimersByTimeAsync(40_000);

    expect((await first).record.isError).toBe(true);
    expect((await call('list_config_changes', input)).record.isError).toBe(false);
  });

  test('中断の信号を SDK に渡し、実行中の呼び出しを止める', async () => {
    const { clients } = fakeClients({ DescribeAlarmsCommand: hang });
    const send = vi.spyOn(clients.cloudwatch, 'send');
    const tools = createInvestigationTools({ targets, clients });
    const controller = new AbortController();
    const result = tools.execute(
      Array.from({ length: 5 }, (_, i) => ({ id: `${i}`, name: 'get_alarms', input: {} })),
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    controller.abort();

    for (const { output } of await result) {
      expect(JSON.parse(output)).toMatchObject({ ok: false, error: { code: 'timeout' } });
    }
    expect(send).toHaveBeenCalledTimes(3);
    const [, options] = send.mock.calls[0] as unknown as [unknown, { abortSignal: AbortSignal }];
    expect(options.abortSignal.aborted).toBe(true);
  });

  test('中断済みなら AWS を呼ばない', async () => {
    const { tools, sent } = setup();
    const records = await tools.execute(
      ALL_CALLS.map(([name, input], index) => ({ id: `${index}`, name, input })),
      { signal: AbortSignal.abort() },
    );

    expect(sent).toEqual([]);
    expect(records).toHaveLength(ALL_CALLS.length);
    for (const { output } of records) expect(output).toContain('"timeout"');
  });
});

test('同時に実行する tool は 3 個まで', async () => {
  let running = 0;
  let max = 0;
  const { tools } = setup({
    DescribeAlarmsCommand: async () => {
      max = Math.max(max, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return {};
    },
  });
  await tools.execute(
    Array.from({ length: 8 }, (_, i) => ({ id: `${i}`, name: 'get_alarms', input: {} })),
  );

  expect(max).toBe(3);
});

test('記録は最大でも DynamoDB の上限の 4 分の 1 に収まる', async () => {
  const { call } = setup({
    FilterLogEventsCommand: () => ({
      events: Array.from({ length: 20 }, () => ({
        timestamp: NOW,
        message: JSON.stringify({ service: 'x', message: '漢'.repeat(5000) }),
      })),
    }),
  });
  const { record } = await call('search_logs', {
    ...SEARCH,
    limit: 20,
    extra: undefined,
  });
  const invalid = await call(
    'search_logs',
    Array.from({ length: 10 }, () => '漢'.repeat(1000)),
  );

  for (const item of [record, invalid.record]) {
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(100_000);
  }
});

describe('tool の定義', () => {
  const { tools } = setup();
  const FORBIDDEN = [
    '$schema',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'minLength',
    'maxLength',
    'maxItems',
    'uniqueItems',
  ];

  const check = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const schema = node as Record<string, unknown>;
    for (const keyword of FORBIDDEN) expect(schema).not.toHaveProperty(keyword);
    if ('minItems' in schema) expect([0, 1]).toContain(schema.minItems);
    if ('format' in schema) {
      expect(schema.format).toBe('date-time');
      expect(schema).not.toHaveProperty('pattern');
    }
    if (typeof schema.pattern === 'string') expect(schema.pattern).not.toMatch(/\(\?/);
    if (schema.type === 'object') {
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required).toEqual(Object.keys(schema.properties as object));
    }
    for (const value of Object.values(schema)) check(value);
  };

  test('12 個ある', () => {
    expect(tools.definitions.map(({ name }) => name)).toEqual([
      'search_logs',
      'get_metrics',
      'get_alarms',
      'get_lambda_config',
      'get_app_config',
      'get_deploy_history',
      'get_bbs_api_permissions',
      'get_request_path_config',
      'list_config_changes',
      'list_source_files',
      'read_source_file',
      'compare_source',
    ]);
  });

  test.each(tools.definitions)('$name は strict で使える', (definition) => {
    expect(definition.name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    expect(definition.description.length).toBeGreaterThanOrEqual(100);
    expect(definition.strict).toBe(true);
    expect(definition.input_schema.type).toBe('object');
    check(definition.input_schema);
  });
});

describe('parseTargets', () => {
  test('正しい一覧を読む', () => {
    expect(parseTargets(JSON.stringify(targets))).toEqual(targets);
  });

  test.each([
    undefined,
    'x',
    JSON.stringify({ ...targets, alarmNames: [] }),
    JSON.stringify({ ...targets, extra: 1 }),
    JSON.stringify({ ...targets, roleArn: '' }),
  ])('不正な一覧を拒否する（%#）', (json) => {
    expect(() => parseTargets(json)).toThrow('調査の対象の一覧');
  });
});

describe('createToolClients', () => {
  const issued = (minutes: number) => ({
    Credentials: {
      AccessKeyId: 'id',
      SecretAccessKey: 'key',
      SessionToken: 'session',
      Expiration: new Date(NOW + minutes * 60_000),
    },
  });

  test('role の ARN が無ければ例外にする', () => {
    expect(() => createToolClients('')).toThrow();
  });

  test('すべての client が同じ認証情報を使い、期限の 5 分前まで使い回す', async () => {
    vi.useFakeTimers({ now: NOW });
    // send は overload が多いので、使う形にする
    const spy = vi.spyOn(STSClient.prototype, 'send') as unknown as Mock<
      (command: { input: object }) => Promise<unknown>
    >;
    const send = spy
      .mockImplementationOnce(() => Promise.reject(awsError('Throttling')))
      .mockImplementation(() => Promise.resolve(issued(30)));
    const clients = createToolClients(targets.roleArn);
    const { cloudtrail, ...rest } = clients;
    const all = [...Object.values(rest), cloudtrail.tokyo, cloudtrail.usEast1];
    const provider = clients.logs.config.credentials;

    await expect(provider()).rejects.toThrow();
    const credentials = await Promise.all(all.map((client) => client.config.credentials()));
    expect(new Set(credentials.map(({ accessKeyId }) => accessKeyId))).toEqual(new Set(['id']));
    // 失敗の 1 回と、成功の 1 回
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].input).toEqual({
      RoleArn: targets.roleArn,
      RoleSessionName: 'shbbs-investigation',
      DurationSeconds: 1800,
    });

    vi.setSystemTime(NOW + 26 * 60_000);
    await clients.s3.config.credentials();
    expect(send.mock.calls.length).toBe(3);
    expect(await clients.cloudfront.config.region()).toBe('us-east-1');
    expect(await clients.ssm.config.region()).toBe('ap-northeast-1');
  });
});
