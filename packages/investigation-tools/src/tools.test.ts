import { describe, expect, test } from 'vitest';
import {
  ALL_CALLS,
  COMMIT_A,
  COMMIT_B,
  LOG_MESSAGES,
  NOW,
  RANGE,
  SEARCH,
  SECRETS,
  awsError,
  setup,
  trailEvent,
} from './test-support';

test('すべての tool が成功し、呼び出しと同じ順に記録を返す', async () => {
  const { tools } = setup();
  const records = await tools.execute(
    ALL_CALLS.map(([name, input], index) => ({ id: `toolu_${index}`, name, input })),
  );

  expect(records.map(({ tool }) => tool)).toEqual(ALL_CALLS.map(([name]) => name));
  expect(records.filter(({ isError }) => isError)).toEqual([]);
  for (const { output } of records) expect(output.length).toBeLessThanOrEqual(10_000);
});

describe('search_logs', () => {
  const events = (data: Record<string, unknown>) => data.events as Record<string, unknown>[];

  test('log の種類ごとに、許可した項目だけを返す', async () => {
    const { call } = setup();
    const { data } = await call('search_logs', SEARCH);
    const [app, runtime, init, console, plain, platform] = events(data);

    expect(app).toMatchObject({
      time: new Date(NOW - 60_000).toISOString(),
      level: 'ERROR',
      message: 'Request failed',
      path: '/api/threads/0190a000-0000-7000-8000-000000000001',
      input: { type: 'object', fields: { title: { type: 'string', length: 3 } } },
      omittedKeys: ['function_arn', 'userId', 'somethingNew'],
    });
    expect(app).not.toHaveProperty('status');
    const error = app!.error as {
      stack: string[];
      cause: { cause: { name: string; cause?: unknown } };
    };
    expect(error.stack).toHaveLength(10);
    expect(error.cause.cause.name).toBe('B');
    expect(error.cause.cause.cause).toBeUndefined();

    expect(runtime).toEqual({
      time: expect.any(String) as string,
      level: 'ERROR',
      requestId: 'request-1',
      errorType: 'SyntaxError',
      stackTrace: ['    at handler (index.mjs:1:1)'],
    });
    expect(init).toMatchObject({
      errorType: 'Runtime.ImportModuleError',
      errorMessage: 'Cannot find module from [IP] [ACCOUNT]',
    });
    expect(console).toMatchObject({ level: 'INFO', textLength: SECRETS.console.length });
    expect(plain).toEqual({
      time: expect.any(String) as string,
      textLength: LOG_MESSAGES.plain.length,
    });
    expect(platform).toMatchObject({
      type: 'platform.report',
      status: 'timeout',
      metrics: { durationMs: 5000, memorySizeMB: 256 },
    });
  });

  test('reject の理由を含みうる message は返さない', async () => {
    const { call } = setup({
      FilterLogEventsCommand: () => ({
        events: [
          {
            timestamp: NOW,
            message: JSON.stringify({
              level: 'ERROR',
              errorType: 'Runtime.UnhandledPromiseRejection',
              errorMessage: SECRETS.errorMessage,
              stackTrace: [
                'Runtime.UnhandledPromiseRejection: x',
                '    at process (index.mjs:1:1)',
              ],
            }),
          },
        ],
      }),
    });
    const { record, data } = await call('search_logs', SEARCH);

    expect(events(data)[0]).toMatchObject({ errorType: 'Runtime.UnhandledPromiseRejection' });
    expect(record.output).not.toContain(SECRETS.errorMessage);
  });

  test('access log は決まった項目だけを返す', async () => {
    const { call, sent } = setup({
      FilterLogEventsCommand: () => ({
        events: [{ timestamp: NOW, message: LOG_MESSAGES.access }],
      }),
    });
    const { data } = await call('search_logs', {
      ...SEARCH,
      source: 'bbs_api_access',
      filter: 'errors',
    });

    expect(events(data)[0]).toEqual({
      time: new Date(NOW).toISOString(),
      requestId: 'request-1',
      status: '500',
      path: '/api/threads',
      integrationError: 'failed for [REDACTED] from [IP]',
    });
    expect(sent[0]!.input).toMatchObject({
      logGroupName: '/aws/apigateway/shbbs-bbs-api',
      filterPattern: '{ ($.status = "4*") || ($.status = "5*") }',
      startTime: Date.parse(RANGE.start_time),
      endTime: NOW,
      limit: 10,
      startFromHead: true,
    });
  });

  test('要求の ID と並び順を指定できる', async () => {
    const { call, sent } = setup();
    const { data } = await call('search_logs', {
      ...SEARCH,
      filter: 'request',
      request_id: 'abcd1234=',
      order: 'newest_first',
      limit: 2,
    });

    expect(sent[0]!.input.filterPattern).toBe(
      '{ ($.apiRequestId = "abcd1234=") || ($.function_request_id = "abcd1234=") || ($.requestId = "abcd1234=") || ($.record.requestId = "abcd1234=") }',
    );
    expect(sent[0]!.input.startFromHead).toBe(false);
    expect(events(data).map((event) => event.time)).toEqual([
      new Date(NOW - 60_000 + 6).toISOString(),
      new Date(NOW - 60_000 + 5).toISOString(),
    ]);
  });

  test('空の page を飛ばし、件数に達するまで読む', async () => {
    let page = 0;
    const { call, sent } = setup({
      FilterLogEventsCommand: () => {
        page += 1;
        return page < 3
          ? { events: [], nextToken: `t${page}` }
          : { events: [{ timestamp: NOW, message: LOG_MESSAGES.plain }] };
      },
    });
    const { data, output } = await call('search_logs', SEARCH);

    expect(sent.map(({ input }) => input.nextToken)).toEqual([undefined, 't1', 't2']);
    expect(events(data)).toHaveLength(1);
    expect(output.truncated).toBe(false);
  });

  test('page は 10 で打ち切り、続きがあることを示す', async () => {
    const { call, sent } = setup({
      FilterLogEventsCommand: () => ({ events: [], nextToken: 'more' }),
    });
    const { output } = await call('search_logs', SEARCH);

    expect(sent).toHaveLength(10);
    expect(output.truncated).toBe(true);
  });

  test('長い結果は後ろから減らし、長い文字列は切る', async () => {
    const message = JSON.stringify({
      level: 'ERROR',
      service: 'bbs-api',
      message: 'あ'.repeat(3000),
    });
    const { call } = setup({
      FilterLogEventsCommand: () => ({
        events: Array.from({ length: 20 }, (_, i) => ({ timestamp: NOW - 100 + i, message })),
      }),
    });
    const { record, output, data } = await call('search_logs', { ...SEARCH, limit: 20 });

    expect(record.output.length).toBeLessThanOrEqual(10_000);
    const kept = events(data);
    expect(kept.length).toBeGreaterThan(0);
    expect(output).toMatchObject({ truncated: true, omitted_items: 20 - kept.length });
    expect(kept[0]!.time).toBe(new Date(NOW - 100).toISOString());
    expect(kept[0]!.message).toBe(`${'あ'.repeat(1000)}…[+2000文字]`);
  });
});

test('get_metrics は 0 でない値、合計、最大を返す', async () => {
  const { call, sent } = setup();
  const { data } = await call('get_metrics', {
    metrics: ['api_5xx', 'api_5xx', 'api_latency'],
    ...RANGE,
  });

  expect(sent).toHaveLength(2);
  expect(sent[0]!.input).toMatchObject({
    Namespace: 'AWS/ApiGateway',
    MetricName: '5xx',
    Dimensions: [{ Name: 'ApiId', Value: 'abc123api' }],
    Period: 60,
    Statistics: ['Sum'],
  });
  expect(data.series).toMatchObject([
    {
      name: 'api_5xx',
      datapoints: 3,
      total: 3,
      max: 2,
      non_zero: [
        ['2027-01-01T11:58:00Z', 1],
        ['2027-01-01T11:59:00Z', 2],
      ],
    },
    { name: 'api_latency', statistic: 'Maximum', max: 20 },
  ]);
});

test.each([
  ['2027-01-01T06:00:00Z', 300],
  ['2026-12-31T12:00:00Z', 1800],
])('get_metrics の集計の間隔は期間の幅で決まる（%s）', async (start_time, period) => {
  const { call, sent } = setup();
  await call('get_metrics', { metrics: ['dynamodb_errors'], start_time, end_time: null });

  expect(sent[0]!.input).toMatchObject({ Namespace: 'SelfHealingBbs', Period: period });
});

test('get_metrics は 6 系列が多くの点を持っても、すべての系列を返す', async () => {
  const { call } = setup({
    GetMetricStatisticsCommand: () => ({
      Datapoints: Array.from({ length: 70 }, (_, i) => ({
        Timestamp: new Date(NOW - (70 - i) * 300_000),
        Sum: 1234.567890123,
        Maximum: 1234.567890123,
      })),
    }),
  });
  const metrics = [
    'bbs_api_invocations',
    'bbs_api_errors',
    'bbs_api_throttles',
    'bbs_api_duration',
    'bbs_api_concurrency',
    'probe_invocations',
  ];
  const { record, data, output } = await call('get_metrics', {
    metrics,
    start_time: '2027-01-01T06:00:00Z',
    end_time: null,
  });

  expect(record.output.length).toBeLessThanOrEqual(10_000);
  const series = data.series as { name: string; non_zero: unknown[] }[];
  expect(series.map(({ name }) => name)).toEqual(metrics);
  for (const { non_zero } of series) expect(non_zero).toHaveLength(33);
  expect(output).toMatchObject({ truncated: true, omitted_items: 6 * (70 - 33) });
});

test('get_metrics は 60 点を超えた分を省き、点が無ければ注記する', async () => {
  const { call } = setup({
    GetMetricStatisticsCommand: () => ({
      Datapoints: Array.from({ length: 70 }, (_, i) => ({
        Timestamp: new Date(NOW - (70 - i) * 300_000),
        Sum: 1,
      })),
    }),
  });
  const input = { metrics: ['probe_errors'], start_time: '2027-01-01T06:00:00Z', end_time: null };
  const { data, output } = await call('get_metrics', input);

  expect((data.series as { non_zero: unknown[] }[])[0]!.non_zero).toHaveLength(60);
  expect(output).toMatchObject({ truncated: true, omitted_items: 10 });

  const empty = setup({ GetMetricStatisticsCommand: () => ({ Datapoints: [] }) });
  expect((await empty.call('get_metrics', input)).output.notes).toHaveLength(1);
});

test('get_alarms は状態と、存在しないアラームを返す', async () => {
  const { call, sent } = setup();
  const { data, output } = await call('get_alarms', {});

  expect(sent[0]!.input).toEqual({ AlarmNames: ['shbbs-bbs-api-5xx', 'shbbs-probe-failure'] });
  expect(data).toMatchObject({
    alarms: [{ state: 'ALARM', since: '2027-01-01T11:55:00.000Z', metric: 'AWS/ApiGateway/5xx' }],
    missing: ['shbbs-probe-failure'],
  });
  expect(output.notes).toHaveLength(1);
});

test('get_lambda_config は live の設定を返し、policy が無ければ null にする', async () => {
  const { call, sent } = setup({
    GetPolicyCommand: () => {
      throw awsError('ResourceNotFoundException');
    },
  });
  const { data } = await call('get_lambda_config', { function: 'probe' });

  expect(sent.map(({ input }) => input.FunctionName ?? 'none')).toContain('shbbs-probe');
  expect(data).toMatchObject({
    version: '3',
    routing: null,
    role: 'arn:aws:iam::[ACCOUNT]:role/shbbs-bbs-api',
    environment: { CONFIG_PATH: '/self-healing-bbs/config/bbs', EXTRA: '[HIDDEN]' },
    reserved_concurrency: 0,
    account_concurrency: { ConcurrentExecutions: 1000, UnreservedConcurrentExecutions: 900 },
    invoke_policy: null,
  });
});

test('get_app_config は現在の値と、新しい順の履歴を返す', async () => {
  const { call, sent } = setup();
  const { data } = await call('get_app_config', {});

  expect(data).toMatchObject({
    parameters: [
      {
        name: 'title-max-length',
        value: '0',
        version: 2,
        history: [
          { version: 2, value: '[HIDDEN]' },
          { version: 1, value: '100' },
        ],
      },
      { name: 'extra', value: '[HIDDEN]', history: [] },
    ],
    missing: ['body-max-length'],
  });
  expect(sent.every(({ input }) => input.WithDecryption === undefined)).toBe(true);
});

test('get_deploy_history は新しい順に返し、壊れた値を示す', async () => {
  const { call } = setup();
  const { data } = await call('get_deploy_history', { app: 'bbs-api' });

  expect(data.history).toMatchObject([
    { version: '2', commit: COMMIT_B },
    { invalid: true, version: 3 },
    { version: '1', commit: COMMIT_A },
  ]);
});

test('parameter の履歴はすべての page を読み、10 件にする', async () => {
  const entry = (n: number) => ({
    Value: JSON.stringify({
      operation: 'rollback',
      version: String(n),
      previousVersion: '1',
      commit: null,
      at: '2027-01-01T00:00:00Z',
    }),
    Version: n,
  });
  const { call } = setup({
    GetParameterHistoryCommand: ({ NextToken }) =>
      NextToken
        ? { Parameters: [11, 12].map(entry) }
        : { Parameters: Array.from({ length: 10 }, (_, i) => entry(i + 1)), NextToken: 'next' },
  });
  const { data, output } = await call('get_deploy_history', { app: 'probe' });

  expect(data.history).toHaveLength(10);
  expect((data.history as { version: string }[])[0]!.version).toBe('12');
  expect(output).toMatchObject({ truncated: true, omitted_items: 2 });
});

test('get_bbs_api_permissions は decode した policy を返し、途中で切らない', async () => {
  const long = 'x'.repeat(3000);
  const { call } = setup({
    GetRolePolicyCommand: () => ({
      PolicyDocument: encodeURIComponent(JSON.stringify({ Sid: long })),
    }),
    ListRolePoliciesCommand: ({ Marker }) =>
      Marker ? { PolicyNames: ['logs'] } : { PolicyNames: ['app'], IsTruncated: true, Marker: 'm' },
  });
  const { data } = await call('get_bbs_api_permissions', {});

  expect(data).toMatchObject({
    trust_policy: { Version: '2012-10-17' },
    permissions_boundary: null,
    attached_policies: ['managed'],
    inline_policies: [
      { name: 'app', document: { Sid: long } },
      { name: 'logs', document: { Sid: long } },
    ],
  });
});

test('get_request_path_config は経路の設定を返す', async () => {
  const { call, sent } = setup();
  const { data } = await call('get_request_path_config', {});

  expect(sent.find(({ command }) => command === 'GetDistributionConfigCommand')!.region).toBe(
    'us-east-1',
  );
  expect(data).toMatchObject({
    cloudfront: {
      origins: [{ id: 'api', protocol_policy: 'https-only', custom_header_names: ['x-origin'] }],
      behaviors: [
        { path_pattern: 'default', function_count: 1 },
        { path_pattern: '/api/*', origin_id: 'api' },
      ],
    },
    routes: [{ route_key: 'ANY /api/{proxy+}' }],
    integrations: [{ uri: 'arn:aws:lambda:x:[ACCOUNT]:function:shbbs-bbs-api:live' }],
    stages: [{ name: '$default', stage_variable_names: ['key'] }],
  });
});

test('結果を減らせない場合は、先頭だけの preview にする', async () => {
  const { call } = setup({
    GetRoutesCommand: () => ({
      Items: Array.from({ length: 40 }, () => ({ RouteKey: '"'.repeat(900) })),
    }),
  });
  const { record, output, data } = await call('get_request_path_config', {});

  expect(record.output.length).toBeLessThanOrEqual(10_000);
  expect(output.truncated).toBe(true);
  expect(data.preview).toEqual(expect.stringContaining('cloudfront'));
});

describe('list_config_changes', () => {
  const input = { area: 'lambda', ...RANGE };
  const changes = (data: Record<string, unknown>) => data.events as Record<string, unknown>[];

  test('関係する更新だけを新しい順に返し、ほかは件数にする', async () => {
    const identity = (userName: string) => ({
      type: 'AssumedRole',
      sessionContext: { sessionIssuer: { userName } },
    });
    const { call } = setup({
      LookupEventsCommand: () => ({
        Events: [
          trailEvent({}, { minutesAgo: 30 }),
          trailEvent(
            { userIdentity: identity('shbbs-deploy'), userAgent: 'aws-cli/2' },
            { minutesAgo: 5, name: 'UpdateAlias' },
          ),
          trailEvent(
            {
              userIdentity: { type: 'AWSService' },
              userAgent: 'x',
              sessionCredentialFromConsole: 'true',
              errorCode: 'AccessDenied',
              requestParameters: null,
              responseElements: {
                functionArn: `arn:aws:lambda:x:${SECRETS.account}:function:shbbs-probe`,
              },
            },
            { minutesAgo: 20 },
          ),
          trailEvent({ requestParameters: { functionName: 'shbbs-bbs-api-other' } }),
          trailEvent({}, { readOnly: 'true' }),
        ],
      }),
    });
    const { data } = await call('list_config_changes', input);

    expect(data.unrelated_changes).toBe(1);
    expect(changes(data)).toMatchObject([
      { event_name: 'UpdateAlias', actor: 'github_actions', via: 'cli' },
      { actor: 'aws_service', via: 'console', error_code: 'AccessDenied', parameters: {} },
      {
        actor: 'other',
        via: 'terraform',
        region: 'ap-northeast-1',
        parameters: { functionName: 'shbbs-bbs-api', timeout: 1 },
      },
    ]);
  });

  test('アプリ設定は ARN の名前でも関係する操作にし、似た path は含めない', async () => {
    const arn = 'arn:aws:ssm:ap-northeast-1:123456789012:parameter';
    const { call } = setup({
      LookupEventsCommand: ({ LookupAttributes }) => ({
        Events:
          (LookupAttributes as { AttributeValue: string }[])[0]!.AttributeValue === 'PutParameter'
            ? [
                trailEvent({
                  requestParameters: { name: `${arn}/self-healing-bbs/config/bbs/body-max-length` },
                }),
                trailEvent({ requestParameters: { name: '/self-healing-bbs/config/bbs-other/x' } }),
              ]
            : [],
      }),
    });
    const { data } = await call('list_config_changes', { ...input, area: 'app_config' });

    expect(data.unrelated_changes).toBe(1);
    expect(changes(data)).toMatchObject([
      {
        parameters: {
          name: 'arn:aws:ssm:ap-northeast-1:[ACCOUNT]:parameter/self-healing-bbs/config/bbs/body-max-length',
        },
      },
    ]);
  });

  test('policyDocument は 2,000 文字まで返す', async () => {
    const { call } = setup({
      LookupEventsCommand: () => ({
        Events: [
          trailEvent({
            requestParameters: { roleName: 'shbbs-bbs-api', policyDocument: 'p'.repeat(2500) },
          }),
        ],
      }),
    });
    const { data } = await call('list_config_changes', { ...input, area: 'iam' });

    expect(changes(data)[0]!.parameters).toMatchObject({
      policyDocument: `${'p'.repeat(2000)}…[+500文字]`,
    });
  });

  test('IAM と CloudFront は us-east-1、アプリ設定は 3 つの操作を順に調べる', async () => {
    const { call, sent, sleeps } = setup({
      LookupEventsCommand: () => ({
        Events: [
          trailEvent({
            requestParameters: { name: '/self-healing-bbs/config/bbs/title-max-length' },
          }),
        ],
      }),
    });
    await call('list_config_changes', { ...input, area: 'iam' });
    await call('list_config_changes', { ...input, area: 'cloudfront' });
    const { data } = await call('list_config_changes', { ...input, area: 'app_config' });

    expect(sent.map(({ region }) => region)).toEqual([
      'us-east-1',
      'us-east-1',
      'ap-northeast-1',
      'ap-northeast-1',
      'ap-northeast-1',
    ]);
    expect(sent.slice(2).map(({ input }) => (input.LookupAttributes as object[])[0])).toMatchObject(
      ['PutParameter', 'DeleteParameter', 'DeleteParameters'].map((name) => ({
        AttributeKey: 'EventName',
        AttributeValue: name,
      })),
    );
    expect(changes(data)).toHaveLength(3);
    expect(sleeps).toEqual([600, 600, 600, 600]);
  });

  test('page は全体で 10 まで、同時に呼んでも 1 つずつ間隔をあける', async () => {
    let running = 0;
    let max = 0;
    const { tools, sent, sleeps } = setup({
      LookupEventsCommand: async () => {
        max = Math.max(max, ++running);
        await Promise.resolve();
        running -= 1;
        return { Events: [], NextToken: 'more' };
      },
    });
    const records = await tools.execute(
      ['lambda', 'app_config'].map((area) => ({
        id: area,
        name: 'list_config_changes',
        input: { ...input, area },
      })),
    );

    expect(sent).toHaveLength(20);
    expect(max).toBe(1);
    expect(sleeps).toHaveLength(19);
    for (const { output } of records) expect(JSON.parse(output)).toMatchObject({ truncated: true });
  });

  const delayNote = 'CloudTrail の記録は平均約 5 分遅れる';

  test('上限に達したら、読み取りも含む最も古い時刻より前が未確認だと伝える', async () => {
    const oldest = trailEvent({}, { minutesAgo: 50, readOnly: 'true' });
    let page = 0;
    const { call } = setup({
      LookupEventsCommand: () => ({
        Events: ++page === 10 ? [oldest] : [trailEvent({}, { minutesAgo: page })],
        NextToken: 'more',
      }),
    });
    const { output } = await call('list_config_changes', input);

    expect(output.truncated).toBe(true);
    expect(output.notes).toEqual([
      delayNote,
      `件数の上限に達したため、${oldest.EventTime.toISOString()} より前の操作は調べていない`,
    ]);
  });

  test('lookup が複数の対象は、上限に達しても時刻を示さない', async () => {
    const { call } = setup({
      LookupEventsCommand: () => ({ Events: [trailEvent({})], NextToken: 'more' }),
    });
    const { output } = await call('list_config_changes', { ...input, area: 'app_config' });

    expect(output.notes).toEqual([delayNote, '件数の上限に達したため、調べていない操作がある']);
  });

  test('上限に達していなければ、遅れの説明だけを付ける', async () => {
    let page = 0;
    const { call } = setup({
      LookupEventsCommand: () => ({
        Events: [trailEvent({})],
        NextToken: ++page < 10 ? 'more' : undefined,
      }),
    });
    const { output } = await call('list_config_changes', input);

    expect(output.truncated).toBe(false);
    expect(output.notes).toEqual([delayNote]);
  });
});

describe('コードの読み取り', () => {
  test('list_source_files は範囲内のテスト以外を返し、一覧を使い回す', async () => {
    const { call, sent } = setup();
    const { data } = await call('list_source_files', { commit: COMMIT_A, area: 'bbs_api' });
    await call('list_source_files', { commit: COMMIT_A, area: 'probe' });

    expect(data.files).toEqual(['apps/bbs-api/src/index.ts', 'packages/shared/src/removed.ts']);
    expect(sent.filter(({ command }) => command === 'ListObjectsV2Command')).toHaveLength(1);
  });

  test('一覧はすべての page を読み、失敗は保持しない', async () => {
    let attempts = 0;
    const { call } = setup({
      ListObjectsV2Command: ({ Prefix, ContinuationToken }) => {
        attempts += 1;
        if (attempts === 1) throw awsError('SlowDown');
        const key = (name: string) => ({ Key: `${String(Prefix)}infra/${name}.tf`, ETag: name });
        return ContinuationToken
          ? { Contents: [key('b')] }
          : { Contents: [key('a')], IsTruncated: true, NextContinuationToken: 'next' };
      },
    });
    const input = { commit: COMMIT_A, area: 'infra' };

    expect((await call('list_source_files', input)).output.error!.aws_error).toBe('SlowDown');
    expect((await call('list_source_files', input)).data.files).toEqual([
      'infra/a.tf',
      'infra/b.tf',
    ]);
  });

  test('read_source_file は行番号を付けて指定の範囲を返す', async () => {
    const { call } = setup();
    const { data } = await call('read_source_file', {
      commit: COMMIT_A,
      path: 'apps/bbs-api/src/index.ts',
      start_line: 2,
      line_count: 1,
    });

    expect(data).toEqual({
      path: 'apps/bbs-api/src/index.ts',
      total_lines: 3,
      start_line: 2,
      lines: ['2: two'],
    });
  });

  test('長いファイルは後ろの行を省く', async () => {
    const text = Array.from({ length: 300 }, () => 'y'.repeat(100)).join('\n');
    const { call } = setup({
      GetObjectCommand: () => ({ Body: { transformToString: () => Promise.resolve(text) } }),
    });
    const { data, output } = await call('read_source_file', {
      commit: COMMIT_A,
      path: 'infra/bbs-api.tf',
      start_line: null,
      line_count: null,
    });

    const lines = data.lines as string[];
    expect(lines[0]).toMatch(/^1: y/);
    expect(output.omitted_items).toBe(200 - lines.length);
  });

  test('compare_source は変わったファイルと差分を返す', async () => {
    const { call, sent } = setup();
    const commits = { from_commit: COMMIT_A, to_commit: COMMIT_B };
    const list = await call('compare_source', { ...commits, path: null });
    expect(sent.some(({ command }) => command === 'GetObjectCommand')).toBe(false);

    expect(list.data.changed_files).toEqual([
      { path: 'apps/bbs-api/src/added.ts', change: 'added' },
      { path: 'apps/bbs-api/src/index.ts', change: 'modified' },
      { path: 'packages/shared/src/removed.ts', change: 'removed' },
    ]);
    const diff = await call('compare_source', { ...commits, path: 'apps/bbs-api/src/index.ts' });
    expect(diff.data.diff).toEqual(['@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three']);
    const added = await call('compare_source', { ...commits, path: 'apps/bbs-api/src/added.ts' });
    expect(added.data.diff).toContain('+added');
  });

  test.each([
    ['unknown_commit', { commit: 'c'.repeat(40), path: 'infra/bbs-api.tf' }],
    ['unknown_path', { commit: COMMIT_A, path: 'apps/bbs-web/src/App.tsx' }],
    ['unknown_path', { commit: COMMIT_A, path: 'apps/bbs-api/src/index.test.ts' }],
    ['unknown_path', { commit: COMMIT_A, path: 'apps/bbs-api/../../.env' }],
  ])('%s を拒否する（%o）', async (code, input) => {
    const { call, sent } = setup();
    const { output } = await call('read_source_file', {
      ...input,
      start_line: null,
      line_count: null,
    });

    expect(output.error!.code).toBe(code);
    expect(sent.some(({ command }) => command === 'GetObjectCommand')).toBe(false);
  });

  test('大きいファイルと、複製が無い commit を断る', async () => {
    const large = setup({ GetObjectCommand: () => ({ ContentLength: 200 * 1024 + 1 }) });
    const input = {
      commit: COMMIT_A,
      path: 'infra/bbs-api.tf',
      start_line: null,
      line_count: null,
    };
    expect((await large.call('read_source_file', input)).output.error!.code).toBe('too_large');

    const empty = setup({ ListObjectsV2Command: () => ({}) });
    expect((await empty.call('read_source_file', input)).output.error!.code).toBe(
      'source_not_found',
    );
  });
});
