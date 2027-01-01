// AWS の各サービス。wire の要求を読み、応答の中身を返す
import { ACCOUNT, API_ID, arn, BBS_API_ROLE, BBS_URL, DISTRIBUTION_ID, REGION } from './state';
import type { AwsState, LambdaFunction, LogEvent, ParameterVersion, TrailEvent } from './state';
import { AwsError } from './wire';
import type { Protocol } from './wire';

export interface WireRequest {
  method: string;
  hostname: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
}

export interface Call {
  service: string;
  protocol: Protocol;
  operation: string;
  region: string;
  input: Record<string, unknown>;
}

const PROTOCOLS: Record<string, Protocol> = {
  monitoring: 'json',
  logs: 'json',
  cloudtrail: 'json',
  ssm: 'json',
  dynamodb: 'json',
  'cognito-idp': 'json',
  lambda: 'rest-json',
  apigateway: 'rest-json',
  sns: 'query',
  iam: 'query',
  sts: 'query',
  s3: 'rest-xml',
  cloudfront: 'rest-xml',
};

const REST_ROUTES: Record<string, [string, RegExp, string[]][]> = {
  lambda: [
    ['GetFunctionConfiguration', /^GET \/2015-03-31\/functions\/([^/]+)\/configuration$/, ['fn']],
    ['GetAlias', /^GET \/2015-03-31\/functions\/([^/]+)\/aliases\/([^/]+)$/, ['fn', 'Name']],
    ['GetFunctionConcurrency', /^GET \/2019-09-30\/functions\/([^/]+)\/concurrency$/, ['fn']],
    ['PutFunctionConcurrency', /^PUT \/2017-10-31\/functions\/([^/]+)\/concurrency$/, ['fn']],
    ['GetPolicy', /^GET \/2015-03-31\/functions\/([^/]+)\/policy$/, ['fn']],
    ['GetAccountSettings', /^GET \/2016-08-19\/account-settings\/?$/, []],
    ['Invoke', /^POST \/2015-03-31\/functions\/([^/]+)\/invocations$/, ['fn']],
  ],
  apigateway: [
    ['GetApi', /^GET \/v2\/apis\/([^/]+)$/, ['ApiId']],
    ['GetRoutes', /^GET \/v2\/apis\/([^/]+)\/routes$/, ['ApiId']],
    ['GetIntegrations', /^GET \/v2\/apis\/([^/]+)\/integrations$/, ['ApiId']],
    ['GetAuthorizers', /^GET \/v2\/apis\/([^/]+)\/authorizers$/, ['ApiId']],
    ['GetStages', /^GET \/v2\/apis\/([^/]+)\/stages$/, ['ApiId']],
  ],
  cloudfront: [
    ['GetDistributionConfig', /^GET \/2020-05-31\/distribution\/([^/]+)\/config$/, ['Id']],
  ],
};

export const decode = (service: string, region: string, request: WireRequest): Call => {
  const protocol = PROTOCOLS[service];
  const unknown = () => new Error(`知らない要求: ${service} ${request.method} ${request.path}`);
  if (!protocol) throw unknown();
  const call = (operation: string, input: Record<string, unknown>): Call => ({
    service,
    protocol,
    operation,
    region,
    input,
  });

  if (protocol === 'json') {
    const operation = request.headers['x-amz-target']?.split('.').at(-1);
    if (!operation) throw unknown();
    return call(operation, JSON.parse(request.body || '{}') as Record<string, unknown>);
  }
  if (protocol === 'query') {
    const input = Object.fromEntries(new URLSearchParams(request.body));
    return call(input.Action!, input);
  }
  if (service === 's3') {
    const Bucket = request.hostname.split('.')[0]!;
    if (request.method !== 'GET') throw unknown();
    if (request.query['list-type'] === '2') {
      return call('ListObjectsV2', { Bucket, Prefix: request.query.prefix });
    }
    return call('GetObject', { Bucket, Key: decodeURIComponent(request.path.slice(1)) });
  }
  const line = `${request.method} ${request.path}`;
  for (const [operation, pattern, names] of REST_ROUTES[service] ?? []) {
    const match = pattern.exec(line);
    if (!match) continue;
    const params = Object.fromEntries(
      names.map((name, i) => [name, decodeURIComponent(match[i + 1]!)]),
    );
    return call(operation, {
      ...request.query,
      ...params,
      ...(operation === 'Invoke' && {
        InvocationType: request.headers['x-amz-invocation-type'],
        Payload: request.body,
      }),
    });
  }
  throw unknown();
};

const seconds = (ms: number) => ms / 1000;
const iso = (ms: number) => new Date(ms).toISOString();

// filterPattern は `{ ($.a.b = "x") || ($.c = "4*") }` と `{ $.a = "x" }` の形だけ
const compileFilter = (pattern: string | undefined) => {
  if (pattern === undefined) return () => true;
  const body = /^\{ (.*) \}$/.exec(pattern)?.[1];
  const parts = body?.split(' || ').map((part) => {
    const match = /^(?:\(\$\.([\w.]+) = "([^"]*)"\)|\$\.([\w.]+) = "([^"]*)")$/.exec(part);
    if (!match) throw new Error(`扱えない filterPattern: ${pattern}`);
    const path = (match[1] ?? match[3])!.split('.');
    const value = (match[2] ?? match[4])!.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    return { path, value: new RegExp(`^${value.replace(/\*/g, '.*')}$`) };
  });
  if (!parts) throw new Error(`扱えない filterPattern: ${pattern}`);
  return ({ message }: LogEvent) => {
    let log: unknown;
    try {
      log = JSON.parse(message);
    } catch {
      return false;
    }
    return parts.some(({ path, value }) => {
      const found = path.reduce<unknown>(
        (node, key) => (node as Record<string, unknown> | undefined)?.[key],
        log,
      );
      return (typeof found === 'string' || typeof found === 'number') && value.test(String(found));
    });
  };
};

const filterLogEvents = (state: AwsState, input: Record<string, unknown>) => {
  const { logGroupName, startTime, endTime, filterPattern, limit, startFromHead, nextToken } =
    input as {
      logGroupName: string;
      startTime: number;
      endTime: number;
      filterPattern?: string;
      limit?: number;
      startFromHead?: boolean;
      nextToken?: string;
    };
  const group = state.logs.get(logGroupName);
  if (!group) throw new AwsError(400, 'ResourceNotFoundException', 'no log group');
  const matched = group
    .filter(({ timestamp }) => timestamp >= startTime && timestamp <= endTime)
    .filter(compileFilter(filterPattern))
    .sort((a, b) => (startFromHead === false ? -1 : 1) * (a.timestamp - b.timestamp));
  const from = Number(nextToken ?? 0);
  const to = from + (limit ?? 10_000);
  return {
    events: matched.slice(from, to).map((event, i) => ({
      eventId: String(from + i),
      logStreamName: '2027/01/01/[1]example',
      timestamp: event.timestamp,
      ingestionTime: event.timestamp,
      message: event.message,
    })),
    nextToken: to < matched.length ? String(to) : undefined,
  };
};

const getMetricStatistics = (state: AwsState, input: Record<string, unknown>) => {
  const { Namespace, MetricName, Dimensions, StartTime, EndTime, Period, Statistics } = input as {
    Namespace: string;
    MetricName: string;
    Dimensions?: { Value: string }[];
    StartTime: number;
    EndTime: number;
    Period: number;
    Statistics: ('Sum' | 'Maximum')[];
  };
  const dimension = Dimensions?.[0]?.Value ?? '';
  const periods = new Map<number, number[]>();
  for (const point of state.metrics) {
    const at = seconds(point.time);
    if (point.namespace !== Namespace || point.metricName !== MetricName) continue;
    if (point.dimension !== dimension || at < StartTime || at >= EndTime) continue;
    const start = Math.floor(at / Period) * Period;
    periods.set(start, [...(periods.get(start) ?? []), point.value]);
  }
  return {
    Label: MetricName,
    Datapoints: [...periods].map(([Timestamp, values]) => ({
      Timestamp,
      Unit: 'None',
      ...Object.fromEntries(
        Statistics.map((statistic) => [
          statistic,
          statistic === 'Sum' ? values.reduce((a, b) => a + b, 0) : Math.max(...values),
        ]),
      ),
    })),
  };
};

const describeAlarms = (state: AwsState, { AlarmNames }: { AlarmNames: string[] }) => ({
  MetricAlarms: AlarmNames.flatMap((name) => {
    const alarm = state.alarms.get(name);
    if (!alarm) return [];
    return [
      {
        AlarmName: name,
        AlarmArn: arn('cloudwatch', `alarm:${name}`),
        AlarmDescription: alarm.description,
        Namespace: alarm.namespace,
        MetricName: alarm.metricName,
        Threshold: 1,
        StateValue: alarm.state,
        StateUpdatedTimestamp: seconds(alarm.since),
        StateTransitionedTimestamp: seconds(alarm.since),
      },
    ];
  }),
});

const cloudTrailRecord = (event: TrailEvent) =>
  JSON.stringify({
    eventVersion: '1.11',
    userIdentity: {
      type: 'IAMUser',
      principalId: 'AIDAEXAMPLEOPERATOR1',
      arn: `arn:aws:iam::${ACCOUNT}:user/operator`,
      accountId: ACCOUNT,
      userName: 'operator',
    },
    eventTime: iso(event.time),
    eventSource: event.source,
    eventName: event.name,
    awsRegion: event.region,
    sourceIPAddress: '192.0.2.10',
    userAgent: event.userAgent,
    requestParameters: event.request,
    responseElements: null,
    readOnly: event.readOnly,
  });

const lookupEvents = (state: AwsState, region: string, input: Record<string, unknown>) => {
  const { LookupAttributes, StartTime, EndTime } = input as {
    LookupAttributes: { AttributeKey: string; AttributeValue: string }[];
    StartTime: number;
    EndTime: number;
  };
  const { AttributeKey, AttributeValue } = LookupAttributes[0]!;
  if (!['EventSource', 'EventName'].includes(AttributeKey)) throw new Error(AttributeKey);
  const events = state.trail
    .filter((event) => event.region === region)
    .filter((event) => seconds(event.time) >= StartTime && seconds(event.time) <= EndTime)
    .filter((event) =>
      AttributeKey === 'EventSource'
        ? event.source === AttributeValue
        : event.name === AttributeValue,
    )
    .sort((a, b) => b.time - a.time);
  return {
    Events: events.map((event, i) => ({
      EventId: `event-${i}`,
      EventName: event.name,
      EventSource: event.source,
      EventTime: seconds(event.time),
      ReadOnly: String(event.readOnly),
      Username: 'operator',
      AccessKeyId: 'AKIAEXAMPLEOPERATOR1',
      Resources: [],
      CloudTrailEvent: cloudTrailRecord(event),
    })),
  };
};

const parameterOf = (name: string, version: ParameterVersion, number: number) => ({
  Name: name,
  ARN: arn('ssm', `parameter${name}`),
  Type: version.type,
  Value: version.value,
  Version: number,
  LastModifiedDate: seconds(version.at),
  DataType: 'text',
});

const ssm = (state: AwsState, operation: string, input: Record<string, unknown>) => {
  const versions = (name: string) => {
    const found = state.parameters.get(name);
    if (!found) throw new AwsError(400, 'ParameterNotFound', 'not found');
    return found;
  };
  const name = input.Name as string;
  switch (operation) {
    case 'GetParameter': {
      const all = versions(name);
      return { Parameter: parameterOf(name, all.at(-1)!, all.length) };
    }
    case 'GetParametersByPath':
      return {
        Parameters: [...state.parameters]
          .filter(
            ([key]) =>
              key.startsWith(`${input.Path as string}/`) &&
              !key.slice((input.Path as string).length + 1).includes('/'),
          )
          .map(([key, all]) => parameterOf(key, all.at(-1)!, all.length)),
      };
    case 'GetParameterHistory':
      return {
        Parameters: versions(name).map((version, i) => ({
          ...parameterOf(name, version, i + 1),
          LastModifiedUser: `arn:aws:iam::${ACCOUNT}:user/operator`,
          Tier: 'Standard',
          Labels: [],
          Policies: [],
        })),
      };
    default:
      throw new Error(`扱えない操作: ssm ${operation}`);
  }
};

const functionOf = (state: AwsState, name: string): [string, LambdaFunction] => {
  const short = name.replace(/^shbbs-/, '');
  if (short !== 'bbs-api' && short !== 'probe') {
    throw new AwsError(404, 'ResourceNotFoundException', 'Function not found');
  }
  return [`shbbs-${short}`, state.functions[short]];
};

const lambda = (state: AwsState, operation: string, input: Record<string, unknown>) => {
  if (operation === 'Invoke') {
    if (input.InvocationType !== 'Event') throw new Error('非同期でない起動');
    state.queued.push({
      functionName: input.fn as string,
      payload: JSON.parse(input.Payload as string) as unknown,
    });
    return { data: '', status: 202 };
  }
  if (operation === 'GetAccountSettings') {
    return {
      data: {
        AccountLimit: { ConcurrentExecutions: 10, UnreservedConcurrentExecutions: 10 },
        AccountUsage: {},
      },
    };
  }
  const [name, fn] = functionOf(state, input.fn as string);
  switch (operation) {
    case 'GetFunctionConfiguration':
      return {
        data: {
          FunctionName: name,
          FunctionArn: arn('lambda', `function:${name}:live`),
          Runtime: 'nodejs24.x',
          Role: `arn:aws:iam::${ACCOUNT}:role/${name}`,
          Handler: 'index.handler',
          Timeout: fn.timeout,
          MemorySize: fn.memory,
          LastModified: iso(fn.lastModified).replace('Z', '+0000'),
          Version: fn.version,
          Environment: { Variables: fn.environment },
          State: 'Active',
          LastUpdateStatus: 'Successful',
        },
      };
    case 'GetAlias':
      return {
        data: {
          AliasArn: arn('lambda', `function:${name}:${input.Name as string}`),
          Name: input.Name,
          FunctionVersion: fn.version,
        },
      };
    case 'GetFunctionConcurrency':
      return {
        data:
          fn.reservedConcurrency === undefined
            ? {}
            : { ReservedConcurrentExecutions: fn.reservedConcurrency },
      };
    case 'GetPolicy':
      if (!fn.permissions) {
        throw new AwsError(
          404,
          'ResourceNotFoundException',
          'The resource you requested does not exist.',
        );
      }
      return {
        data: {
          Policy: JSON.stringify({ Version: '2012-10-17', Statement: fn.permissions }),
          RevisionId: 'revision-1',
        },
      };
    default:
      throw new Error(`扱えない操作: lambda ${operation}`);
  }
};

const apiGateway = (state: AwsState, operation: string, { ApiId }: Record<string, unknown>) => {
  if (ApiId !== API_ID) throw new AwsError(404, 'NotFoundException', 'Invalid API identifier');
  switch (operation) {
    case 'GetApi':
      return {
        apiId: API_ID,
        name: 'shbbs-bbs-api',
        protocolType: 'HTTP',
        disableExecuteApiEndpoint: false,
      };
    case 'GetRoutes':
      return { items: state.routes };
    case 'GetIntegrations':
      return {
        items: [
          {
            integrationId: 'integ1',
            integrationType: 'AWS_PROXY',
            integrationMethod: 'POST',
            integrationUri: arn('lambda', 'function:shbbs-bbs-api:live'),
            payloadFormatVersion: '2.0',
            timeoutInMillis: 30_000,
          },
        ],
      };
    case 'GetAuthorizers':
      return {
        items: [
          {
            authorizerId: 'auth1',
            name: 'cognito',
            authorizerType: 'JWT',
            identitySource: ['$request.header.Authorization'],
            jwtConfiguration: {
              issuer: `https://cognito-idp.${REGION}.amazonaws.com/example`,
              audience: ['exampleclientid'],
            },
          },
        ],
      };
    default:
      return {
        items: [
          {
            stageName: '$default',
            autoDeploy: true,
            defaultRouteSettings: { throttlingRateLimit: 10, throttlingBurstLimit: 5 },
          },
        ],
      };
  }
};

const distribution = ({ Id }: Record<string, unknown>) => {
  if (Id !== DISTRIBUTION_ID) throw new AwsError(404, 'NoSuchDistribution', 'not found');
  const behavior = (origin: string, methods: string[]) => ({
    TargetOriginId: origin,
    AllowedMethods: { Quantity: methods.length, Items: { Method: methods } },
    CachePolicyId: 'example-cache-policy',
    FunctionAssociations: { Quantity: 0 },
  });
  return {
    DistributionConfig: {
      Enabled: true,
      Aliases: { Quantity: 1, Items: { CNAME: [new URL(BBS_URL).hostname] } },
      Origins: {
        Quantity: 1,
        Items: {
          Origin: [
            {
              Id: 'api',
              DomainName: `${API_ID}.execute-api.${REGION}.amazonaws.com`,
              CustomOriginConfig: { OriginProtocolPolicy: 'https-only' },
              CustomHeaders: { Quantity: 0 },
            },
          ],
        },
      },
      DefaultCacheBehavior: behavior('web', ['GET', 'HEAD']),
      CacheBehaviors: {
        Quantity: 1,
        Items: {
          CacheBehavior: [
            { PathPattern: '/api/*', ...behavior('api', ['GET', 'HEAD', 'POST', 'DELETE']) },
          ],
        },
      },
    },
  };
};

const iam = (state: AwsState, operation: string, input: Record<string, unknown>) => {
  if (input.RoleName !== BBS_API_ROLE) throw new AwsError(404, 'NoSuchEntity', 'not found');
  const encoded = (document: object) => encodeURIComponent(JSON.stringify(document));
  const result = (data: object) => ({
    [`${operation}Response`]: { [`${operation}Result`]: data },
  });
  switch (operation) {
    case 'GetRole':
      return result({
        Role: {
          Path: '/',
          RoleName: BBS_API_ROLE,
          RoleId: 'AROAEXAMPLEBBSAPI001',
          Arn: `arn:aws:iam::${ACCOUNT}:role/${BBS_API_ROLE}`,
          CreateDate: '2026-12-01T00:00:00Z',
          AssumeRolePolicyDocument: encoded({
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: 'sts:AssumeRole',
                Principal: { Service: 'lambda.amazonaws.com' },
              },
            ],
          }),
        },
      });
    case 'ListRolePolicies':
      return result({ PolicyNames: { member: ['app'] }, IsTruncated: false });
    case 'GetRolePolicy':
      return result({
        RoleName: BBS_API_ROLE,
        PolicyName: input.PolicyName,
        PolicyDocument: encoded({
          Version: '2012-10-17',
          Statement: state.policies['shbbs-bbs-api'],
        }),
      });
    case 'ListAttachedRolePolicies':
      return result({ AttachedPolicies: '', IsTruncated: false });
    default:
      throw new Error(`扱えない操作: iam ${operation}`);
  }
};

const sts = (state: AwsState, operation: string) => {
  if (operation !== 'AssumeRole') throw new Error(`扱えない操作: sts ${operation}`);
  const AccessKeyId = `ASIAEXAMPLETOOLROLE${state.assumedKeys.size + 1}`;
  state.assumedKeys.add(AccessKeyId);
  return {
    AssumeRoleResponse: {
      AssumeRoleResult: {
        Credentials: {
          AccessKeyId,
          SecretAccessKey: 'example-secret',
          SessionToken: 'example-session-token',
          Expiration: iso(Date.now() + 30 * 60_000),
        },
        AssumedRoleUser: {
          AssumedRoleId: 'AROAEXAMPLE:shbbs-investigation',
          Arn: arn('sts', 'assumed-role/shbbs-investigation/shbbs-investigation'),
        },
      },
    },
  };
};

const s3 = (state: AwsState, operation: string, input: Record<string, unknown>) => {
  if (operation === 'GetObject') {
    const text = state.source.get(input.Key as string);
    if (text === undefined) throw new AwsError(404, 'NoSuchKey', 'not found');
    return text;
  }
  const Prefix = input.Prefix as string;
  const Contents = [...state.source]
    .filter(([key]) => key.startsWith(Prefix))
    .map(([Key, text]) => ({
      Key,
      // 内容が同じなら同じ値になればよい
      ETag: `"${Buffer.from(text).toString('base64').slice(-32)}-${text.length}-${hash(text)}"`,
      Size: Buffer.byteLength(text),
    }));
  return {
    ListBucketResult: {
      Name: input.Bucket,
      Prefix,
      KeyCount: Contents.length,
      MaxKeys: 1000,
      IsTruncated: false,
      Contents,
    },
  };
};

const hash = (text: string) => {
  let value = 0;
  for (const char of text) value = (value * 31 + char.codePointAt(0)!) % 4_294_967_291;
  return value;
};

export interface Response {
  data: object | string;
  status?: number;
}

export const execute = (state: AwsState, principal: string, call: Call): Response => {
  const { service, operation, region, input } = call;
  switch (service) {
    case 'dynamodb':
      return { data: state.dynamo.handle(operation, input) };
    case 'monitoring':
      if (operation === 'DescribeAlarms') {
        return { data: describeAlarms(state, input as { AlarmNames: string[] }) };
      }
      if (operation === 'GetMetricStatistics') return { data: getMetricStatistics(state, input) };
      break;
    case 'logs':
      if (operation === 'FilterLogEvents') return { data: filterLogEvents(state, input) };
      break;
    case 'cloudtrail':
      if (operation === 'LookupEvents') return { data: lookupEvents(state, region, input) };
      break;
    case 'ssm':
      return { data: ssm(state, operation, input) };
    case 'lambda':
      return lambda(state, operation, input);
    case 'apigateway':
      return { data: apiGateway(state, operation, input) };
    case 'cloudfront':
      return { data: distribution(input) };
    case 'iam':
      return { data: iam(state, operation, input) };
    case 'sts':
      return { data: sts(state, operation) };
    case 's3':
      return { data: s3(state, operation, input) };
    case 'sns': {
      const { content } = JSON.parse(input.Message as string) as {
        content: { title: string; description: string };
      };
      state.notifications.push({
        sender: principal,
        title: content.title,
        description: content.description,
      });
      return {
        data: { PublishResponse: { PublishResult: { MessageId: 'message-1' } } },
      };
    }
    case 'cognito-idp':
      if (operation === 'AdminInitiateAuth') {
        return {
          data: {
            AuthenticationResult: {
              AccessToken: 'example-access-token',
              ExpiresIn: 3600,
              TokenType: 'Bearer',
            },
          },
        };
      }
      break;
  }
  throw new Error(`扱えない操作: ${service} ${operation}`);
};
