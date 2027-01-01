import { createToolClients, type ToolClients } from './clients';
import { createInvestigationTools } from './execute';
import type { InvestigationTargets } from './targets';

export const NOW = Date.parse('2027-01-01T12:00:00Z');
export const ACCOUNT = '123456789012';
export const COMMIT_A = 'a'.repeat(40);
export const COMMIT_B = 'b'.repeat(40);

/** どの tool の出力にも、入力の記録にも現れてはいけない文字列。 */
export const SECRETS = {
  env: 'SECRET-env-value',
  userId: 'SECRET-user-id',
  actor: 'SECRET-actor-name',
  sourceIp: '203.0.113.77',
  accessKey: 'ASIASECRETSECRET1234',
  modifiedBy: 'SECRET-modified-by',
  secureString: 'SECRET-secure-string',
  header: 'SECRET-header-value',
  stageVariable: 'SECRET-stage-variable',
  errorMessage: 'SECRET-error-message',
  console: 'SECRET-console-text',
  email: 'secret.person@example.com',
  token: 'eyJhbGciOiJ9.eyJzdWIiOiJ9.c2lnbmF0dXJl',
  account: ACCOUNT,
  ip: '198.51.100.23',
};

export const targets: InvestigationTargets = {
  roleArn: `arn:aws:iam::${ACCOUNT}:role/shbbs-investigation`,
  logGroups: {
    bbs_api: '/aws/lambda/shbbs-bbs-api',
    bbs_api_access: '/aws/apigateway/shbbs-bbs-api',
    probe: '/aws/lambda/shbbs-probe',
  },
  functions: { 'bbs-api': 'shbbs-bbs-api', probe: 'shbbs-probe' },
  bbsApiRoleName: 'shbbs-bbs-api',
  apiId: 'abc123api',
  distributionId: 'E1DISTRIBUTION',
  artifactBucket: 'shbbs-artifact-test',
  configPath: '/self-healing-bbs/config/bbs',
  configNames: ['title-max-length', 'body-max-length'],
  historyPath: '/self-healing-bbs/deploy/history',
  alarmNames: ['shbbs-bbs-api-5xx', 'shbbs-probe-failure'],
};

export type Input = Record<string, unknown>;
export type Handlers = Record<string, (input: Input) => unknown>;

export interface Sent {
  command: string;
  region: string;
  input: Input;
}

const named = (name: string) => Object.assign(new Error(`arn:aws:iam::${ACCOUNT}:root`), { name });
export const awsError = (name: string) => Object.assign(named(name), { $metadata: {} });

const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000);

const appLog = JSON.stringify({
  level: 'ERROR',
  message: 'Request failed',
  timestamp: '2027-01-01T11:59:00.000Z',
  service: 'bbs-api',
  function_arn: `arn:aws:lambda:ap-northeast-1:${ACCOUNT}:function:x`,
  event: 'request_failed',
  method: 'POST',
  path: `/api/threads/0190a000-0000-7000-8000-000000000001`,
  userId: SECRETS.userId,
  somethingNew: SECRETS.console,
  status: { nested: SECRETS.console },
  error: {
    name: 'TypeError',
    location: 'file:///var/task/index.mjs:1',
    stack: Array.from({ length: 15 }, (_, i) => `    at f${i} (file:///var/task/index.mjs:1:1)`),
    extra: SECRETS.console,
    cause: { name: 'A', cause: { name: 'B', cause: { name: 'C' } } },
  },
  input: { type: 'object', fields: { title: { type: 'string', length: 3 } } },
});

export const LOG_MESSAGES = {
  app: appLog,
  runtime: JSON.stringify({
    level: 'ERROR',
    requestId: 'request-1',
    message: {
      errorType: 'SyntaxError',
      errorMessage: SECRETS.errorMessage,
      stackTrace: [`SyntaxError: ${SECRETS.errorMessage}`, '    at handler (index.mjs:1:1)'],
    },
  }),
  init: JSON.stringify({
    errorType: 'Runtime.ImportModuleError',
    errorMessage: `Cannot find module from ${SECRETS.ip} ${ACCOUNT}`,
    stackTrace: ['    at load (index.mjs:1:1)'],
  }),
  console: JSON.stringify({ level: 'INFO', message: SECRETS.console }),
  plain: `${SECRETS.console} plain`,
  platform: JSON.stringify({
    time: '2027-01-01T11:59:00.000Z',
    type: 'platform.report',
    record: {
      requestId: 'request-1',
      status: 'timeout',
      runtimeVersionArn: `arn:aws:lambda:::runtime:${SECRETS.console}`,
      metrics: { durationMs: 5000, memorySizeMB: 256, other: 1 },
    },
  }),
  access: JSON.stringify({
    requestId: 'request-1',
    status: '500',
    path: '/api/threads',
    integrationError: `failed for ${SECRETS.email} from ${SECRETS.ip}`,
    userId: SECRETS.userId,
    sourceIp: SECRETS.sourceIp,
  }),
};

export const trailEvent = (
  overrides: Input = {},
  { name = 'UpdateFunctionConfiguration', minutesAgo = 10, readOnly = 'false' } = {},
) => ({
  EventName: name,
  EventTime: at(minutesAgo),
  ReadOnly: readOnly,
  Username: SECRETS.actor,
  AccessKeyId: SECRETS.accessKey,
  CloudTrailEvent: JSON.stringify({
    awsRegion: 'ap-northeast-1',
    sourceIPAddress: SECRETS.sourceIp,
    userAgent: 'APN/1.0 HashiCorp/1.0 Terraform/1.14.0',
    errorMessage: SECRETS.errorMessage,
    userIdentity: {
      type: 'AssumedRole',
      arn: `arn:aws:sts::${ACCOUNT}:assumed-role/x/${SECRETS.actor}`,
      accessKeyId: SECRETS.accessKey,
      sessionContext: { sessionIssuer: { userName: SECRETS.actor } },
    },
    requestParameters: {
      functionName: 'shbbs-bbs-api',
      timeout: 1,
      environment: { variables: { KEY: SECRETS.env } },
      description: SECRETS.console,
    },
    ...overrides,
  }),
});

export const SOURCE_FILES: Record<string, Record<string, string>> = {
  [COMMIT_A]: {
    'apps/bbs-api/src/index.ts': 'one\ntwo\nthree\n',
    'apps/bbs-api/src/index.test.ts': 'test',
    'apps/bbs-web/src/App.tsx': 'web',
    'apps/probe/src/probe.ts': 'probe',
    'packages/shared/src/test-support.ts': 'test',
    'packages/shared/src/removed.ts': 'removed',
    'infra/bbs-api.tf': `account = "${ACCOUNT}"\n`,
  },
  [COMMIT_B]: {
    'apps/bbs-api/src/index.ts': 'one\nTWO\nthree\n',
    'apps/probe/src/probe.ts': 'probe',
    'apps/bbs-api/src/added.ts': 'added',
    'infra/bbs-api.tf': `account = "${ACCOUNT}"\n`,
  },
};

const history = (value: unknown, version: number, type = 'String') => ({
  Value: typeof value === 'string' ? value : JSON.stringify(value),
  Version: version,
  Type: type,
  LastModifiedDate: at(100 - version),
  LastModifiedUser: SECRETS.modifiedBy,
});

const deploy = (version: string, commit: string | null) => ({
  operation: 'deploy',
  version,
  previousVersion: null,
  commit,
  at: '2027-01-01T11:00:00.000Z',
});

const policyDocument = encodeURIComponent(
  JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: 'dynamodb:GetItem',
        Resource: `arn:aws:dynamodb:ap-northeast-1:${ACCOUNT}:table/posts`,
      },
    ],
  }),
);

export const handlers = (): Handlers => ({
  FilterLogEventsCommand: () => ({
    events: Object.values(LOG_MESSAGES).map((message, index) => ({
      timestamp: NOW - 60_000 + index,
      logStreamName: SECRETS.console,
      message,
    })),
  }),
  GetMetricStatisticsCommand: () => ({
    Datapoints: [
      { Timestamp: at(1), Sum: 2, Maximum: 20 },
      { Timestamp: at(3), Sum: 0, Maximum: 0 },
      { Timestamp: at(2), Sum: 1, Maximum: 10 },
    ],
  }),
  DescribeAlarmsCommand: () => ({
    MetricAlarms: [
      {
        AlarmName: 'shbbs-bbs-api-5xx',
        AlarmArn: `arn:aws:cloudwatch:ap-northeast-1:${ACCOUNT}:alarm:x`,
        StateValue: 'ALARM',
        StateReason: SECRETS.console,
        StateTransitionedTimestamp: at(5),
        AlarmDescription: '掲示板の API が 5xx を返した',
        Threshold: 1,
        Namespace: 'AWS/ApiGateway',
        MetricName: '5xx',
      },
    ],
  }),
  GetFunctionConfigurationCommand: () => ({
    Version: '3',
    Runtime: 'nodejs24.x',
    Handler: 'index.handler',
    Timeout: 5,
    MemorySize: 256,
    State: 'Active',
    Role: `arn:aws:iam::${ACCOUNT}:role/shbbs-bbs-api`,
    Environment: {
      Variables: { CONFIG_PATH: '/self-healing-bbs/config/bbs', EXTRA: SECRETS.env },
    },
  }),
  GetAliasCommand: () => ({ FunctionVersion: '3' }),
  GetFunctionConcurrencyCommand: () => ({ ReservedConcurrentExecutions: 0 }),
  GetAccountSettingsCommand: () => ({
    AccountLimit: { ConcurrentExecutions: 1000, UnreservedConcurrentExecutions: 900 },
  }),
  GetPolicyCommand: () => ({
    Policy: JSON.stringify({
      Statement: [{ Sid: 'AllowHttpApi', Resource: `arn:aws:lambda:x:${ACCOUNT}:function:y` }],
    }),
  }),
  GetParametersByPathCommand: () => ({
    Parameters: [
      { Name: '/self-healing-bbs/config/bbs/title-max-length', ...history('0', 2) },
      {
        Name: '/self-healing-bbs/config/bbs/extra',
        ...history(SECRETS.secureString, 1, 'SecureString'),
      },
    ],
  }),
  GetParameterHistoryCommand: ({ Name }) => {
    const name = String(Name);
    if (name.endsWith('/history/bbs-api')) {
      return {
        Parameters: [
          history('{}', 1),
          history(deploy('1', COMMIT_A), 2),
          history(SECRETS.console, 3),
          history(deploy('2', COMMIT_B), 4),
        ],
      };
    }
    if (name.endsWith('/history/probe')) return { Parameters: [history('{}', 1)] };
    if (name.endsWith('/body-max-length')) throw awsError('ParameterNotFound');
    return {
      Parameters: [history('100', 1), history(SECRETS.secureString, 2, 'SecureString')],
    };
  },
  GetRoleCommand: () => ({
    Role: { RoleId: SECRETS.console, AssumeRolePolicyDocument: policyDocument },
  }),
  ListRolePoliciesCommand: () => ({ PolicyNames: ['app', 'logs'] }),
  GetRolePolicyCommand: () => ({ PolicyDocument: policyDocument }),
  ListAttachedRolePoliciesCommand: () => ({
    AttachedPolicies: [{ PolicyName: 'managed', PolicyArn: `arn:aws:iam::${ACCOUNT}:policy/m` }],
  }),
  GetDistributionConfigCommand: () => ({
    DistributionConfig: {
      Enabled: true,
      Aliases: { Items: ['bbs.example.com'] },
      Origins: {
        Items: [
          {
            Id: 'api',
            DomainName: 'abc123api.execute-api.ap-northeast-1.amazonaws.com',
            CustomOriginConfig: { OriginProtocolPolicy: 'https-only' },
            CustomHeaders: { Items: [{ HeaderName: 'x-origin', HeaderValue: SECRETS.header }] },
          },
        ],
      },
      DefaultCacheBehavior: { TargetOriginId: 'web', FunctionAssociations: { Quantity: 1 } },
      CacheBehaviors: { Items: [{ PathPattern: '/api/*', TargetOriginId: 'api' }] },
    },
  }),
  GetApiCommand: () => ({ Name: 'shbbs-bbs-api', ProtocolType: 'HTTP' }),
  GetRoutesCommand: () => ({
    Items: [{ RouteKey: 'ANY /api/{proxy+}', Target: 'integrations/i' }],
  }),
  GetIntegrationsCommand: () => ({
    Items: [
      {
        IntegrationId: 'i',
        IntegrationUri: `arn:aws:lambda:x:${ACCOUNT}:function:shbbs-bbs-api:live`,
      },
    ],
  }),
  GetAuthorizersCommand: () => ({ Items: [{ AuthorizerId: 'z', Name: 'cognito' }] }),
  GetStagesCommand: () => ({
    Items: [{ StageName: '$default', StageVariables: { key: SECRETS.stageVariable } }],
  }),
  LookupEventsCommand: () => ({ Events: [trailEvent()] }),
  ListObjectsV2Command: ({ Prefix }) => {
    const commit = String(Prefix).split('/')[1]!;
    return {
      Contents: Object.entries(SOURCE_FILES[commit] ?? {}).map(([path, text]) => ({
        Key: `${String(Prefix)}${path}`,
        ETag: `"${text}"`,
      })),
    };
  },
  GetObjectCommand: ({ Key }) => {
    const [, commit, ...path] = String(Key).split('/');
    const text = SOURCE_FILES[commit!]![path.join('/')]!;
    return { ContentLength: text.length, Body: { transformToString: () => Promise.resolve(text) } };
  },
});

interface FakeTarget {
  config: { region: () => Promise<string> };
  middlewareStack: {
    add: (
      middleware: (
        next: unknown,
        context: { commandName?: string },
      ) => (args: { input: unknown }) => Promise<unknown>,
      options: { step: 'initialize'; name: string; priority: 'high' },
    ) => void;
  };
}

/** 本物の SDK client の送信を横取りして、偽の応答を返す。通信はしない。 */
export const fakeClients = (responses: Handlers) => {
  const sent: Sent[] = [];
  const clients: ToolClients = createToolClients(targets.roleArn);
  const { cloudtrail, ...rest } = clients;

  // SDK の client の型の union は呼び出せないので、使う部分だけの形にする
  const all = [
    ...Object.values(rest),
    cloudtrail.tokyo,
    cloudtrail.usEast1,
  ] as unknown as FakeTarget[];
  for (const client of all) {
    client.middlewareStack.add(
      (_next, context) => async (args) => {
        const command = context.commandName!;
        const input = args.input as Input;
        sent.push({ command, region: await client.config.region(), input });
        const handler = responses[command];
        if (!handler) throw new Error(`no handler: ${command}`);
        const output = (await handler(input)) as object;
        return { output: { $metadata: {}, ...output }, response: {} };
      },
      { step: 'initialize', name: 'fake', priority: 'high' },
    );
  }
  return { clients, sent };
};

export const setup = (overrides: Handlers = {}) => {
  const { clients, sent } = fakeClients({ ...handlers(), ...overrides });
  let time = NOW;
  const sleeps: number[] = [];
  const tools = createInvestigationTools({
    targets,
    clients,
    now: () => time,
    sleep: (ms) => {
      sleeps.push(ms);
      time += ms;
      return Promise.resolve();
    },
  });

  const call = async (name: string, input: unknown) => {
    const [record] = await tools.execute([{ id: 'toolu_1', name, input }]);
    const output = JSON.parse(record!.output) as {
      ok: boolean;
      truncated: boolean;
      notes: string[];
      omitted_items?: number;
      error?: { code: string; message: string; aws_error?: string };
      untrusted_data: Record<string, unknown>;
    };
    return { record: record!, output, data: output.untrusted_data };
  };

  return { tools, sent, sleeps, call };
};

export const RANGE = { start_time: '2027-01-01T11:00:00Z', end_time: null };

export const SEARCH = {
  source: 'bbs_api',
  ...RANGE,
  filter: 'all',
  request_id: null,
  order: 'oldest_first',
  limit: null,
};

/** すべての tool を 1 回以上使う呼び出し。 */
export const ALL_CALLS: [string, unknown][] = [
  ['search_logs', SEARCH],
  ['search_logs', { ...SEARCH, source: 'bbs_api_access' }],
  ['search_logs', { ...SEARCH, source: 'probe' }],
  [
    'get_metrics',
    {
      metrics: ['api_5xx', 'bbs_api_errors', 'probe_errors', 'dynamodb_errors', 'api_latency'],
      ...RANGE,
    },
  ],
  ['get_alarms', {}],
  ['get_lambda_config', { function: 'bbs-api' }],
  ['get_lambda_config', { function: 'probe' }],
  ['get_app_config', {}],
  ['get_deploy_history', { app: 'bbs-api' }],
  ['get_deploy_history', { app: 'probe' }],
  ['get_bbs_api_permissions', {}],
  ['get_request_path_config', {}],
  ...['lambda', 'iam', 'api_gateway', 'app_config', 'cloudfront'].map((area): [string, unknown] => [
    'list_config_changes',
    { area, ...RANGE },
  ]),
  ['list_source_files', { commit: COMMIT_A, area: 'infra' }],
  [
    'read_source_file',
    { commit: COMMIT_A, path: 'infra/bbs-api.tf', start_line: null, line_count: null },
  ],
  ['compare_source', { from_commit: COMMIT_A, to_commit: COMMIT_B, path: null }],
  [
    'compare_source',
    { from_commit: COMMIT_A, to_commit: COMMIT_B, path: 'apps/bbs-api/src/index.ts' },
  ],
];
