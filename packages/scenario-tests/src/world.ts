// 正常な状態の AWS と、シナリオが使う操作。handler は apps の実際の index.ts
import type { Context } from 'aws-lambda';
import { ALARM_DESCRIPTIONS } from '@self-healing-bbs/notifier/alarms';
import type { AlarmState } from '@self-healing-bbs/incident-store';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { vi } from 'vitest';
import { createBoard, PROBE_USER, REPOSITORY, USER } from './app-logs';
import { installAws, principals } from './aws';
import { createFakeClaude } from './claude';
import { createDynamoDb } from './dynamodb';
import { matchesPattern, transform } from './event-rules';
import type { Notification, Pattern, Rule } from './event-rules';
import { parsePolicyDocument } from './iam-policy';
import type { Statement } from './iam-policy';
import {
  ACCOUNT,
  ADMIN_URL,
  API_ID,
  API_KEY_PARAMETER,
  arn,
  BBS_API_ROLE,
  BBS_URL,
  BUCKET,
  CLIENT_ID,
  CONFIG_PATH,
  CREDENTIALS_PARAMETER,
  DISTRIBUTION_ID,
  HISTORY_PATH,
  INCIDENTS_TABLE,
  INVESTIGATOR_ARN,
  LOG_GROUPS,
  POSTS_TABLE,
  REGION,
  TOPIC_ARN,
  USER_POOL_ID,
} from './state';
import type { AwsState, TrailEvent } from './state';
import { evaluate, findBlock, parseTerraform } from './terraform';
import type { Value } from './terraform';

export const START = Date.parse('2027-01-01T01:00:00.000Z');
export const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const COMMIT_OLD = 'a'.repeat(40);
export const COMMIT_NEW = 'b'.repeat(40);
export const API_KEY = 'sk-ant-api03-example-key';
const PROBE_PASSWORD = 'example-probe-password';
export const POST_TITLE = '週末の予定について';

export const ALARMS = Object.keys(ALARM_DESCRIPTIONS);

const infra = (name: string) => readFileSync(join(REPOSITORY, 'infra', name), 'utf8');

const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/shbbs-investigation`;

const TARGETS = {
  roleArn: ROLE_ARN,
  logGroups: LOG_GROUPS,
  functions: { 'bbs-api': 'shbbs-bbs-api', probe: 'shbbs-probe' },
  bbsApiRoleName: BBS_API_ROLE,
  apiId: API_ID,
  distributionId: DISTRIBUTION_ID,
  artifactBucket: BUCKET,
  configPath: CONFIG_PATH,
  configNames: ['title-max-length', 'body-max-length'],
  historyPath: HISTORY_PATH,
  alarmNames: ALARMS,
};

const ENVIRONMENT = {
  'incident-handler': {
    INCIDENTS_TABLE_NAME: INCIDENTS_TABLE,
    ALARM_NAMES: JSON.stringify(ALARMS),
    NOTIFICATION_TOPIC_ARN: TOPIC_ARN,
    ADMIN_URL,
    INVESTIGATOR_FUNCTION_ARN: INVESTIGATOR_ARN,
  },
  investigator: {
    INCIDENTS_TABLE_NAME: INCIDENTS_TABLE,
    NOTIFICATION_TOPIC_ARN: TOPIC_ARN,
    ADMIN_URL,
    INVESTIGATION_TARGETS: JSON.stringify(TARGETS),
    CLAUDE_API_KEY_PARAMETER: API_KEY_PARAMETER,
  },
  'ops-api': { INCIDENTS_TABLE_NAME: INCIDENTS_TABLE },
  'bbs-api': { CONFIG_PATH, POSTS_TABLE_NAME: POSTS_TABLE },
  probe: {
    BBS_URL,
    USER_POOL_ID,
    USER_POOL_CLIENT_ID: CLIENT_ID,
    CREDENTIALS_PARAMETER,
  },
};

// infra の環境変数と過不足がないことを確かめてから使う
const assertEnvironment = () => {
  for (const [app, variables] of Object.entries(ENVIRONMENT)) {
    const module = findBlock(parseTerraform(infra(`${app}.tf`)), 'module', app.replace('-', '_'));
    const declared = module.attributes.environment;
    if (declared?.type !== 'object') throw new Error(`environment がない: ${app}`);
    const expected = Object.keys(declared.entries).sort().join();
    if (Object.keys(variables).sort().join() !== expected) {
      throw new Error(`環境変数が infra と違う: ${app} ${expected}`);
    }
  }
};

type Handler = (input: unknown, context: Context) => Promise<unknown>;

const importHandlers = async () => {
  assertEnvironment();
  Object.assign(process.env, {
    ...ENVIRONMENT['incident-handler'],
    ...ENVIRONMENT.investigator,
    AWS_REGION: REGION,
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLEFUNCTION0',
    AWS_SECRET_ACCESS_KEY: 'example-secret',
    // 手元の設定を読まない
    AWS_CONFIG_FILE: '/nonexistent',
    AWS_SHARED_CREDENTIALS_FILE: '/nonexistent',
    AWS_EC2_METADATA_DISABLED: 'true',
  });
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_SESSION_TOKEN;
  const [incidentHandler, investigator, opsApi] = await Promise.all([
    import('../../../apps/incident-handler/src/index'),
    import('../../../apps/investigator/src/index'),
    import('../../../apps/ops-api/src/index'),
  ]);
  return {
    incidentHandler: incidentHandler.handler as unknown as Handler,
    investigator: investigator.handler as unknown as Handler,
    opsApi: opsApi.handler as unknown as Handler,
  };
};

let handlers: ReturnType<typeof importHandlers> | undefined;

export const readOnlyPolicy = (): Statement[] => {
  const values: Record<string, string> = {
    region: REGION,
    account_id: ACCOUNT,
    bbs_api_log_group: LOG_GROUPS.bbs_api,
    bbs_api_access_log_group: LOG_GROUPS.bbs_api_access,
    probe_log_group: LOG_GROUPS.probe,
    bbs_api_function_name: TARGETS.functions['bbs-api'],
    probe_function_name: TARGETS.functions.probe,
    bbs_api_role_name: BBS_API_ROLE,
    api_id: API_ID,
    distribution_arn: `arn:aws:cloudfront::${ACCOUNT}:distribution/${DISTRIBUTION_ID}`,
    artifact_bucket_arn: `arn:aws:s3:::${BUCKET}`,
    config_path: CONFIG_PATH,
    history_path: HISTORY_PATH,
    ssm_prefix: '/self-healing-bbs',
  };
  const json = infra('investigation-role-policy.json').replace(
    /\$\{(\w+)\}/g,
    (_, name: string) => {
      const value = values[name];
      if (value === undefined) throw new Error(`知らない参照: ${name}`);
      return value;
    },
  );
  return (JSON.parse(json) as { Statement: Statement[] }).Statement;
};

const REFERENCES: Record<string, string> = {
  'local.region': REGION,
  'data.aws_caller_identity.current.account_id': ACCOUNT,
  'local.bbs_config_path': CONFIG_PATH,
  'local.default_event_bus_arn': arn('events', 'event-bus/default'),
  'local.probe_credentials.arn': arn('ssm', `parameter${CREDENTIALS_PARAMETER}`),
  'aws_dynamodb_table.posts.arn': arn('dynamodb', `table/${POSTS_TABLE}`),
  'aws_dynamodb_table.incidents.arn': arn('dynamodb', `table/${INCIDENTS_TABLE}`),
  'aws_sns_topic.notifications.arn': TOPIC_ARN,
  'module.investigator.alias_arn': INVESTIGATOR_ARN,
  'aws_ssm_parameter.secret["secret/claude-api-key"].arn': arn(
    'ssm',
    `parameter${API_KEY_PARAMETER}`,
  ),
  'aws_iam_role.investigation.arn': ROLE_ARN,
  'aws_cognito_user_pool.main.arn': arn('cognito-idp', `userpool/${USER_POOL_ID}`),
};

export const policyOf = (file: string, name: string) =>
  parsePolicyDocument(infra(file), name, REFERENCES);

export const policies = (): Record<string, Statement[]> => ({
  'shbbs-incident-handler': policyOf('incident-handler.tf', 'incident_handler'),
  'shbbs-investigator': policyOf('investigator.tf', 'investigator'),
  'shbbs-investigation': readOnlyPolicy(),
  'shbbs-ops-api': policyOf('ops-api.tf', 'ops_api'),
  'shbbs-bbs-api': policyOf('bbs-api.tf', 'bbs_api'),
  'shbbs-probe': policyOf('probe.tf', 'probe'),
});

const incidentRule = (): Pattern => {
  const rule = findBlock(
    parseTerraform(infra('incident-handler.tf')),
    'resource',
    'aws_cloudwatch_event_rule',
    'incident_alarm',
  ).attributes.event_pattern;
  if (rule?.type !== 'call' || rule.name !== 'jsonencode') throw new Error('rule の形が違う');
  return evaluate(rule.args[0]!, {
    'local.incident_alarm_names': ALARMS,
  }) as unknown as Pattern;
};

const alarmDefinitions = () => {
  const locals = parseTerraform(infra('monitoring.tf')).blocks.locals![0]!.body;
  const alarms = locals.attributes.incident_alarms;
  if (alarms?.type !== 'object') throw new Error('アラームの定義がない');
  const filter = 'aws_cloudwatch_log_metric_filter.dynamodb_errors.metric_transformation[0]';
  const references: Record<string, Value> = {
    [`${filter}.namespace`]: 'SelfHealingBbs',
    [`${filter}.name`]: 'DynamoDbErrors',
  };
  return Object.values(alarms.entries).map((alarm) => {
    if (alarm.type !== 'object') throw new Error('アラームの定義の形が違う');
    const text = (key: string) => evaluate(alarm.entries[key]!, references) as string;
    return {
      name: text('name'),
      description: text('description'),
      namespace: text('namespace'),
      metricName: text('metric_name'),
    };
  });
};

const accessLogKeys = () => {
  const locals = parseTerraform(infra('locals.tf')).blocks.locals![0]!.body;
  const format = locals.attributes.api_access_log_format;
  const object = format?.type === 'call' ? format.args[0] : undefined;
  if (object?.type !== 'object') throw new Error('access log の format がない');
  return Object.keys(object.entries);
};

export const routeKey = () => {
  const route = findBlock(
    parseTerraform(infra('bbs-api.tf')),
    'resource',
    'aws_apigatewayv2_route',
    'bbs',
  ).attributes.route_key;
  if (route?.type !== 'string') throw new Error('route_key がない');
  return route.value;
};

// infra は tfvars などの手元のファイルがありうるので、拡張子で選ぶ
const sourceFiles = () =>
  ['apps/bbs-api', 'apps/probe', 'packages/shared', 'infra'].flatMap((root) =>
    readdirSync(join(REPOSITORY, root), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|tf|json)$/.test(entry.name))
      .map((entry) => relative(REPOSITORY, join(entry.parentPath, entry.name)))
      .filter((path) => !/(^|\/)(node_modules|dist|\.terraform)\//.test(path)),
  );

const deployment = (version: string, previousVersion: string, commit: string, at: number) => ({
  value: JSON.stringify({
    operation: 'deploy',
    version,
    previousVersion,
    commit,
    at: new Date(at).toISOString(),
  }),
  type: 'String' as const,
  at,
});

const initialState = (): AwsState => {
  const past = START - 10 * DAY;
  const text = (value: string, at = past) => ({ value, type: 'String' as const, at });
  const secret = (value: string) => ({ value, type: 'SecureString' as const, at: past });
  const empty = text('{}', past - DAY);
  const files = sourceFiles().map(
    (path) => [path, readFileSync(join(REPOSITORY, path), 'utf8')] as const,
  );
  const fn = (environment: Record<string, string>, version: string, timeout: number) => ({
    version,
    timeout,
    memory: 256,
    lastModified: past,
    environment: { ...environment, NODE_OPTIONS: '--enable-source-maps' },
  });
  const noise = (name: string, source: string, request: object, readOnly = false): TrailEvent => ({
    name,
    source,
    region: source === 'iam.amazonaws.com' ? 'us-east-1' : REGION,
    time: START - 20 * MINUTE,
    readOnly,
    userAgent: 'aws-cli/2.0',
    request: request as Record<string, unknown>,
  });

  return {
    dynamo: createDynamoDb(),
    logs: new Map(Object.values(LOG_GROUPS).map((name) => [name, []])),
    metrics: [],
    alarms: new Map(
      alarmDefinitions().map(({ name, ...rest }) => [
        name,
        { state: 'OK' as const, since: past, ...rest },
      ]),
    ),
    parameters: new Map([
      [`${CONFIG_PATH}/title-max-length`, [text('100')]],
      [`${CONFIG_PATH}/body-max-length`, [text('2000')]],
      [`${HISTORY_PATH}/bbs-api`, [empty, deployment('3', '2', COMMIT_OLD, past)]],
      [`${HISTORY_PATH}/probe`, [empty, deployment('2', '1', COMMIT_OLD, past)]],
      [API_KEY_PARAMETER, [secret(API_KEY)]],
      [
        CREDENTIALS_PARAMETER,
        [secret(JSON.stringify({ username: PROBE_USER.name, password: PROBE_PASSWORD }))],
      ],
    ]),
    functions: {
      'bbs-api': {
        ...fn(ENVIRONMENT['bbs-api'], '3', 5),
        permissions: [
          {
            Sid: 'AllowHttpApi',
            Effect: 'Allow',
            Principal: { Service: 'apigateway.amazonaws.com' },
            Action: 'lambda:InvokeFunction',
            Resource: arn('lambda', 'function:shbbs-bbs-api:live'),
          },
        ],
      },
      probe: fn(ENVIRONMENT.probe, '2', 30),
    },
    policies: policies(),
    routes: [
      {
        routeId: 'route1',
        routeKey: routeKey(),
        target: 'integrations/integ1',
        authorizationType: 'JWT',
        authorizerId: 'auth1',
        authorizationScopes: ['aws.cognito.signin.user.admin'],
      },
    ],
    // 掲示板と関係のない変更と、読み取り
    trail: [
      noise('UpdateFunctionConfiguration20150331v2', 'lambda.amazonaws.com', {
        functionName: 'other-function',
      }),
      noise(
        'GetFunctionConfiguration20150331v2',
        'lambda.amazonaws.com',
        { functionName: 'shbbs-bbs-api' },
        true,
      ),
      noise('UpdateRole', 'iam.amazonaws.com', { roleName: 'other-role' }),
      noise('UpdateApi', 'apigateway.amazonaws.com', { apiId: 'otherapi99' }),
    ],
    source: new Map(
      [COMMIT_OLD, COMMIT_NEW].flatMap((commit) =>
        files.map(([path, body]) => [`source/${commit}/${path}`, body] as const),
      ),
    ),
    assumedKeys: new Set(),
    faults: [],
    records: [],
    notifications: [],
    queued: [],
  };
};

const context = (functionName: string) =>
  ({
    functionName,
    functionVersion: '1',
    awsRequestId: crypto.randomUUID(),
    memoryLimitInMB: '256',
    invokedFunctionArn: arn('lambda', `function:${functionName}:live`),
  }) as Context;

// 短い待ちは時計を進めてすぐに続ける。長いものは timeout の監視なので、本物に渡す
const skipShortWaits = () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const immediates = new Set<unknown>();
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    ms = 0,
    ...args: unknown[]
  ) => {
    if (ms > 5000) return realSetTimeout(callback, ms, ...args);
    const handle = setImmediate(() => {
      vi.setSystemTime(Date.now() + ms);
      callback(...args);
    });
    immediates.add(handle);
    return handle;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
    if (immediates.has(handle)) clearImmediate(handle as unknown as NodeJS.Immediate);
    else realClearTimeout(handle);
  });
};

const captureOutput = () => {
  const output: string[] = [];
  const write = (chunk: string | Uint8Array) => {
    output.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(write);
  vi.spyOn(process.stderr, 'write').mockImplementation(write);
  return output;
};

export const createWorld = async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  const output = captureOutput();
  skipShortWaits();
  handlers ??= importHandlers();
  const { incidentHandler, investigator, opsApi } = await handlers;

  const state = initialState();
  installAws(state);
  const board = createBoard(state, output, accessLogKeys());
  const claude = createFakeClaude([
    ACCOUNT,
    USER.id,
    PROBE_USER.id,
    API_KEY,
    PROBE_PASSWORD,
    POST_TITLE,
    '外形監視が 1 分ごとに作成し',
  ]);
  vi.stubGlobal('fetch', claude.fetch);

  const failureRules = JSON.parse(infra('failure-notifications.json')) as Record<string, Rule>;
  const alarmRule = incidentRule();

  /** AWS が出す event を、失敗の通知の rule に通す */
  const publishFailure = (event: object) => {
    for (const rule of Object.values(failureRules)) {
      if (!matchesPattern(rule.pattern, event)) continue;
      const { content } = JSON.parse(transform(rule, event)) as Notification;
      const { title, description } = content;
      state.notifications.push({ sender: 'eventbridge', title, description });
    }
  };

  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  const alarmEvent = (name: string, value: AlarmState, previous: AlarmState) => ({
    version: '0',
    id: crypto.randomUUID(),
    'detail-type': 'CloudWatch Alarm State Change',
    source: 'aws.cloudwatch',
    account: ACCOUNT,
    time: new Date().toISOString(),
    region: REGION,
    resources: [arn('cloudwatch', `alarm:${name}`)],
    detail: {
      alarmName: name,
      state: {
        value,
        reason: 'Threshold Crossed',
        timestamp: new Date().toISOString().replace('Z', '+0000'),
      },
      previousState: { value: previous },
    },
  });

  const invokeIncidentHandler = (input: unknown) =>
    principals.run('shbbs-incident-handler', () =>
      incidentHandler(input, context('shbbs-incident-handler')),
    );

  // 状態を先に変えてから、event を同時に渡す
  const alarms = async (names: string[], value: AlarmState) => {
    const events = names.flatMap((name) => {
      const alarm = state.alarms.get(name);
      if (!alarm) throw new Error(`知らないアラーム: ${name}`);
      const previous = alarm.state;
      Object.assign(alarm, { state: value, since: Date.now() });
      const event = alarmEvent(name, value, previous);
      return matchesPattern(alarmRule, event) ? [event] : [];
    });
    await Promise.all(events.map(invokeIncidentHandler));
  };

  const api = async (
    method: string,
    path: string,
    { admin = true, body }: { admin?: boolean; body?: object } = {},
  ) => {
    const [rawPath, rawQueryString = ''] = path.split('?');
    const event = {
      version: '2.0',
      routeKey: 'ANY /api/ops/{proxy+}',
      rawPath,
      rawQueryString,
      headers: { 'content-type': 'application/json' },
      requestContext: {
        requestId: crypto.randomUUID(),
        domainName: 'ops.example.com',
        http: { method, path: rawPath, protocol: 'HTTP/1.1', sourceIp: '192.0.2.30' },
        authorizer: {
          jwt: {
            claims: {
              token_use: 'access',
              sub: '9a1c3b55-3333-4d2f-a7e1-0c4b8f6a2d11',
              username: 'example-admin',
              ...(admin && { 'cognito:groups': '[admin]' }),
            },
          },
        },
      },
      body: body && JSON.stringify(body),
      isBase64Encoded: false,
    };
    const response = (await principals.run('shbbs-ops-api', () =>
      opsApi(event, context('shbbs-ops-api')),
    )) as { statusCode: number; body: string };
    if (response.statusCode !== 200) {
      const errors = output
        .join('')
        .split('\n')
        .filter((line) => line.includes('"ERROR"'));
      throw new Error(`管理 API: ${response.statusCode} ${response.body} ${errors.join('\n')}`);
    }
    return JSON.parse(response.body) as unknown;
  };

  /** 積まれた非同期の起動を実行する。失敗はアラーム 7 が知らせる */
  const runQueued = async () => {
    const results: unknown[] = [];
    for (const { functionName, payload } of state.queued.splice(0)) {
      if (functionName !== INVESTIGATOR_ARN) throw new Error(`知らない起動先: ${functionName}`);
      try {
        results.push(
          await principals.run('shbbs-investigator', () =>
            investigator(payload, context('shbbs-investigator')),
          ),
        );
      } catch (error) {
        results.push(error);
        advance(MINUTE);
        publishFailure(alarmEvent('shbbs-investigator-errors', 'ALARM', 'OK'));
      }
    }
    return results;
  };

  /** 積まれた起動が実行されないまま、期限が切れる */
  const expireQueued = () => {
    for (const { functionName, payload } of state.queued.splice(0)) {
      advance(5 * MINUTE);
      publishFailure({
        version: '0',
        id: crypto.randomUUID(),
        'detail-type': 'Lambda Function Invocation Result - Failure',
        source: 'lambda',
        account: ACCOUNT,
        time: new Date().toISOString(),
        region: REGION,
        resources: [functionName],
        detail: {
          version: '1.0',
          timestamp: new Date().toISOString(),
          requestContext: {
            requestId: crypto.randomUUID(),
            functionArn: functionName,
            condition: 'EventAgeExceeded',
            approximateInvokeCount: 0,
          },
          requestPayload: payload,
        },
      });
    }
  };

  const trail = (
    name: string,
    source: string,
    request: Record<string, unknown>,
    userAgent = 'aws-cli/2.31.0',
  ) =>
    state.trail.push({
      name,
      source,
      region: source === 'iam.amazonaws.com' ? 'us-east-1' : REGION,
      time: Date.now(),
      readOnly: false,
      userAgent,
      request,
    });

  return {
    state,
    claude: claude.state,
    output,
    advance,
    alarms,
    reconcile: () => invokeIncidentHandler({ action: 'reconcile' }),
    runQueued,
    expireQueued,
    api,
    trail,
    ...board,
  };
};

export type World = Awaited<ReturnType<typeof createWorld>>;
