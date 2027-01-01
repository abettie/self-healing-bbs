import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { targetsSchema } from './targets';
import { ACCOUNT, ALL_CALLS, type Sent, setup, targets } from './test-support';

const infra = new URL('../../../infra/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, infra), 'utf8');
const template = read('investigation-role-policy.json');
const terraform = read('investigation-role.tf');

const REGION = 'ap-northeast-1';
const API = `arn:aws:apigateway:${REGION}::/apis/${targets.apiId}`;
const BUCKET = `arn:aws:s3:::${targets.artifactBucket}`;
const DISTRIBUTION = `arn:aws:cloudfront::${ACCOUNT}:distribution/${targets.distributionId}`;

const VALUES: Record<string, string> = {
  region: REGION,
  account_id: ACCOUNT,
  bbs_api_log_group: targets.logGroups.bbs_api,
  bbs_api_access_log_group: targets.logGroups.bbs_api_access,
  probe_log_group: targets.logGroups.probe,
  bbs_api_function_name: targets.functions['bbs-api'],
  probe_function_name: targets.functions.probe,
  bbs_api_role_name: targets.bbsApiRoleName,
  api_id: targets.apiId,
  distribution_arn: DISTRIBUTION,
  artifact_bucket_arn: BUCKET,
  config_path: targets.configPath,
  history_path: targets.historyPath,
  ssm_prefix: '/self-healing-bbs',
};

interface Statement {
  Sid: string;
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  NotAction?: string | string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}

const { Statement: statements } = JSON.parse(
  template.replace(/\$\{(\w+)\}/g, (_, name: string) => VALUES[name]!),
) as { Statement: Statement[] };

const list = (value: string | string[] | undefined) => (value === undefined ? [] : [value].flat());

const matches = (pattern: string, value: string) =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
  ).test(value);

interface Request {
  action: string;
  resource: string;
  context?: Record<string, string>;
}

const applies = (statement: Statement, { action, resource, context = {} }: Request) => {
  const actionMatches = statement.NotAction
    ? !list(statement.NotAction).some((pattern) => matches(pattern, action))
    : list(statement.Action).some((pattern) => matches(pattern, action));
  const conditionsMatch = Object.entries(statement.Condition ?? {}).every(([operator, keys]) => {
    if (!['StringEquals', 'StringLike'].includes(operator)) throw new Error(operator);
    return Object.entries(keys).every(([key, expected]) => {
      const actual = context[key];
      return (
        actual !== undefined &&
        list(expected).some((value) =>
          operator === 'StringLike' ? matches(value, actual) : value === actual,
        )
      );
    });
  });
  return (
    actionMatches &&
    conditionsMatch &&
    list(statement.Resource).some((pattern) => matches(pattern, resource))
  );
};

const isAllowed = (policy: Statement[], request: Request) => {
  const applied = policy.filter((statement) => applies(statement, request));
  return (
    applied.some(({ Effect }) => Effect === 'Allow') &&
    !applied.some(({ Effect }) => Effect === 'Deny')
  );
};

const READ_ACTIONS = [
  'logs:FilterLogEvents',
  'cloudwatch:DescribeAlarms',
  'cloudwatch:GetMetricStatistics',
  'cloudtrail:LookupEvents',
  'lambda:GetAccountSettings',
  'lambda:GetFunctionConfiguration',
  'lambda:GetAlias',
  'lambda:GetFunctionConcurrency',
  'lambda:GetPolicy',
  'ssm:GetParametersByPath',
  'ssm:GetParameterHistory',
  'iam:GetRole',
  'iam:ListRolePolicies',
  'iam:GetRolePolicy',
  'iam:ListAttachedRolePolicies',
  'apigateway:GET',
  'cloudfront:GetDistributionConfig',
  's3:ListBucket',
  's3:GetObject',
];
const UNSCOPED = [
  'cloudwatch:GetMetricStatistics',
  'cloudtrail:LookupEvents',
  'lambda:GetAccountSettings',
];
const allows = statements.filter(({ Effect }) => Effect === 'Allow');

test('許可は、決めた読み取りの操作だけ', () => {
  const actions = allows.flatMap(({ Action }) => list(Action));

  expect(new Set(actions)).toEqual(new Set(READ_ACTIONS));
  expect(actions.filter((action) => action.includes('*'))).toEqual([]);
  expect(allows.filter(({ NotAction }) => NotAction)).toEqual([]);
  // 拒否から除く一覧も、同じ操作にする
  const others = statements.flatMap(({ NotAction }) => list(NotAction));
  expect(new Set(others)).toEqual(new Set(READ_ACTIONS));
});

test('対象を * にするのは、限定できない操作だけで、region を限定する', () => {
  const unscoped = allows.filter(({ Resource }) => list(Resource).includes('*'));

  expect(unscoped.flatMap(({ Action }) => list(Action))).toEqual(UNSCOPED);
  for (const { Condition } of unscoped) {
    expect(Condition).toEqual({
      StringEquals: { 'aws:RequestedRegion': [REGION, 'us-east-1'] },
    });
  }
});

describe('拒否', () => {
  const region = { 'aws:RequestedRegion': REGION };
  const ssm = `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/self-healing-bbs`;
  const fn = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:shbbs-bbs-api`;
  const role = `arn:aws:iam::${ACCOUNT}:role/shbbs-bbs-api`;
  const log = `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/shbbs-bbs-api:*`;
  const table = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/posts`;

  const requests: [string, string][] = [
    ['lambda:UpdateFunctionConfiguration', fn],
    ['lambda:PutFunctionConcurrency', fn],
    ['lambda:InvokeFunction', `${fn}:live`],
    ['lambda:GetFunction', fn],
    ['ssm:PutParameter', `${ssm}/config/bbs/title-max-length`],
    ['iam:PutRolePolicy', role],
    ['s3:PutObject', `${BUCKET}/source/x`],
    ['s3:DeleteObject', `${BUCKET}/source/x`],
    ['logs:PutLogEvents', log],
    ['logs:StartQuery', log],
    ['dynamodb:GetItem', table],
    ['dynamodb:Query', table],
    ['dynamodb:Scan', table],
    ['dynamodb:PutItem', table],
    ['apigateway:POST', API],
    ['apigateway:PATCH', API],
    ['cloudfront:UpdateDistribution', DISTRIBUTION],
    ['kms:Decrypt', `arn:aws:kms:${REGION}:${ACCOUNT}:key/k`],
    ['sts:AssumeRole', role],
    ['ssm:GetParameter', `${ssm}/secret/probe-credentials`],
    ['ssm:GetParameterHistory', `${ssm}/secret/probe-credentials`],
    ['ssm:GetParametersByPath', `${ssm}/secret`],
  ];
  const everything: Statement = { Sid: 'All', Effect: 'Allow', Action: '*', Resource: '*' };

  test.each(requests)('%s %s', (action, resource) => {
    expect(isAllowed(statements, { action, resource, context: region })).toBe(false);
    // 後から広い許可が加わっても拒否する
    expect(isAllowed([...statements, everything], { action, resource, context: region })).toBe(
      false,
    );
  });
});

// 送られた command を、IAM の操作と対象にする
const toRequest = ({ command, region, input }: Sent): Request => {
  const name = command.replace(/Command$/, '');
  const arn = (service: string, rest: string) => `arn:aws:${service}:${region}:${ACCOUNT}:${rest}`;
  const context = { 'aws:RequestedRegion': region };
  const text = (key: string) => String(input[key]);
  const request = (action: string, resource: string, extra: Record<string, string> = {}) => ({
    action,
    resource,
    context: { ...context, ...extra },
  });
  const fn = () =>
    arn('lambda', `function:${text('FunctionName')}${input.Qualifier ? ':live' : ''}`);

  switch (name) {
    case 'FilterLogEvents':
      return request(`logs:${name}`, arn('logs', `log-group:${text('logGroupName')}:*`));
    case 'DescribeAlarms':
      return request(`cloudwatch:${name}`, arn('cloudwatch', 'alarm:*'));
    case 'GetMetricStatistics':
      return request(`cloudwatch:${name}`, '*');
    case 'LookupEvents':
      return request(`cloudtrail:${name}`, '*');
    case 'GetAccountSettings':
      return request(`lambda:${name}`, '*');
    case 'GetFunctionConfiguration':
    case 'GetFunctionConcurrency':
    case 'GetPolicy':
      return request(`lambda:${name}`, fn());
    case 'GetAlias':
      return request(`lambda:${name}`, fn());
    case 'GetParametersByPath':
      return request(`ssm:${name}`, arn('ssm', `parameter${text('Path')}`));
    case 'GetParameterHistory':
      return request(`ssm:${name}`, arn('ssm', `parameter${text('Name')}`));
    case 'GetRole':
    case 'ListRolePolicies':
    case 'GetRolePolicy':
    case 'ListAttachedRolePolicies':
      return request(`iam:${name}`, `arn:aws:iam::${ACCOUNT}:role/${text('RoleName')}`);
    case 'GetApi':
    case 'GetRoutes':
    case 'GetIntegrations':
    case 'GetAuthorizers':
    case 'GetStages': {
      const path = name === 'GetApi' ? '' : `/${name.slice(3).toLowerCase()}`;
      return request(
        'apigateway:GET',
        `arn:aws:apigateway:${region}::/apis/${text('ApiId')}${path}`,
      );
    }
    case 'GetDistributionConfig':
      return request(
        `cloudfront:${name}`,
        `arn:aws:cloudfront::${ACCOUNT}:distribution/${text('Id')}`,
      );
    case 'ListObjectsV2':
      return request('s3:ListBucket', `arn:aws:s3:::${text('Bucket')}`, {
        's3:prefix': text('Prefix'),
      });
    case 'GetObject':
      return request('s3:GetObject', `arn:aws:s3:::${text('Bucket')}/${text('Key')}`);
    default:
      throw new Error(`対応表に無い: ${name}`);
  }
};

test('tool が送る操作はすべて許可され、使わない許可は無い', async () => {
  const { tools, sent } = setup();
  const records = await tools.execute(
    ALL_CALLS.map(([name, input], index) => ({ id: `${index}`, name, input })),
  );
  expect(records.filter(({ isError }) => isError)).toEqual([]);

  const requests = sent.map(toRequest);
  expect(requests.filter((request) => !isAllowed(statements, request))).toEqual([]);
  expect(new Set(requests.map(({ action }) => action))).toEqual(new Set(READ_ACTIONS));
  // 対象の一覧の 1 件ごとに、使われていることを確かめる
  const unused = allows.flatMap((statement) =>
    list(statement.Action).flatMap((action) =>
      requests.some((request) => request.action === action && applies(statement, request))
        ? []
        : [`${statement.Sid}: ${action}`],
    ),
  );
  expect(unused).toEqual([]);
});

const keysOf = (block: string, indent: number) =>
  [...block.matchAll(new RegExp(`^ {${indent}}"?([\\w-]+)"?\\s*=`, 'gm'))].map((m) => m[1]!);

const blockAfter = (start: string, end: string) => {
  const from = terraform.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  return terraform.slice(from + start.length, terraform.indexOf(end, from + start.length));
};

test('policy の placeholder と、templatefile に渡す key が一致する', () => {
  const placeholders = new Set([...template.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]!));
  const passed = keysOf(blockAfter('investigation-role-policy.json", {', '})))'), 4);

  expect(new Set(passed)).toEqual(placeholders);
  expect(new Set(Object.keys(VALUES))).toEqual(placeholders);
});

test('Terraform の対象の一覧と、targets の key が一致する', () => {
  const block = blockAfter('investigation_targets = jsonencode({', '\n  })');

  expect(keysOf(block, 4)).toEqual(Object.keys(targetsSchema.shape));
  expect(keysOf(block, 6)).toEqual([
    ...Object.keys(targetsSchema.shape.logGroups.shape),
    ...Object.keys(targetsSchema.shape.functions.shape),
  ]);
});

test('role に付く policy は 1 つだけ', () => {
  const all = readdirSync(infra)
    .filter((name) => name.endsWith('.tf'))
    .map(read)
    .join('\n');

  expect(terraform.match(/resource "aws_iam_role_policy" /g)).toHaveLength(1);
  expect(all.match(/aws_iam_role\.investigation\.(id|name)\b/g)).toHaveLength(1);
  expect(terraform).not.toMatch(/policy_attachment|managed_policy_arns|inline_policy/);
});
