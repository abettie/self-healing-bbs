// SDK の送信を受け取り、主体の policy で認可してから各サービスに渡す
import { AsyncLocalStorage } from 'node:async_hooks';
import { Readable } from 'node:stream';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { vi } from 'vitest';
import { isAllowed } from './iam-policy';
import type { Request } from './iam-policy';
import { decode, execute } from './services';
import type { Call, WireRequest } from './services';
import { ACCOUNT, arn } from './state';
import type { AwsState } from './state';
import { AwsError, failure, success } from './wire';
import type { Reply } from './wire';

/** どの関数の handler の中か */
export const principals = new AsyncLocalStorage<string>();

// 掲示板の側の要求は、調査基盤の記録に入れない
const APPLICATION = new Set(['shbbs-bbs-api', 'shbbs-probe']);

type Values = Record<string, { S?: string } | undefined>;
interface DynamoItem {
  TableName: string;
  IndexName?: string;
  Key?: Values;
  Item?: Values;
  ExpressionAttributeValues?: Values;
}

const dynamoRequest = (operation: string, item: DynamoItem): Request => {
  const index = item.IndexName ? `/index/${item.IndexName}` : '';
  const pk = item.Key?.pk ?? item.Item?.pk ?? item.ExpressionAttributeValues?.[':pk'];
  return {
    action: `dynamodb:${operation}`,
    resource: arn('dynamodb', `table/${item.TableName}${index}`),
    context: pk?.S === undefined ? {} : { 'dynamodb:LeadingKeys': [pk.S] },
  };
};

const toRequests = ({ service, operation, region, input }: Call): Request[] => {
  const text = (key: string) => String(input[key]);
  const context = { 'aws:RequestedRegion': region };
  const one = (action: string, resource: string, extra: Record<string, string> = {}) => [
    { action, resource, context: { ...context, ...extra } },
  ];
  const fn = (action: string) => {
    const name = text('fn');
    const full = name.startsWith('arn:')
      ? name
      : arn('lambda', `function:${name}${input.Qualifier ? ':live' : ''}`, region);
    return one(action, full);
  };

  switch (service) {
    case 'dynamodb':
      if (operation === 'TransactWriteItems') {
        const items = input.TransactItems as Record<string, DynamoItem>[];
        return items.map((entry) => {
          const [kind, item] = Object.entries(entry)[0]!;
          return dynamoRequest(`${kind}Item`, item);
        });
      }
      return [dynamoRequest(operation, input as unknown as DynamoItem)];
    case 'monitoring':
      return operation === 'DescribeAlarms'
        ? one(`cloudwatch:${operation}`, arn('cloudwatch', 'alarm:*', region))
        : one(`cloudwatch:${operation}`, '*');
    case 'logs':
      return one(`logs:${operation}`, arn('logs', `log-group:${text('logGroupName')}:*`, region));
    case 'cloudtrail':
      return one(`cloudtrail:${operation}`, '*');
    case 'ssm':
      return one(
        `ssm:${operation}`,
        arn('ssm', `parameter${text(operation === 'GetParametersByPath' ? 'Path' : 'Name')}`),
      );
    case 'lambda':
      if (operation === 'GetAccountSettings') return one(`lambda:${operation}`, '*');
      return fn(operation === 'Invoke' ? 'lambda:InvokeFunction' : `lambda:${operation}`);
    case 'apigateway': {
      const path = operation === 'GetApi' ? '' : `/${operation.slice(3).toLowerCase()}`;
      return one('apigateway:GET', `arn:aws:apigateway:${region}::/apis/${text('ApiId')}${path}`);
    }
    case 'cloudfront':
      return one(
        `cloudfront:${operation}`,
        `arn:aws:cloudfront::${ACCOUNT}:distribution/${text('Id')}`,
      );
    case 'iam':
      return one(`iam:${operation}`, `arn:aws:iam::${ACCOUNT}:role/${text('RoleName')}`);
    case 'sts':
      return one(`sts:${operation}`, text('RoleArn'));
    case 's3':
      return operation === 'ListObjectsV2'
        ? one('s3:ListBucket', `arn:aws:s3:::${text('Bucket')}`, { 's3:prefix': text('Prefix') })
        : one('s3:GetObject', `arn:aws:s3:::${text('Bucket')}/${text('Key')}`);
    case 'sns':
      return one(`sns:${operation}`, text('TopicArn'));
    case 'cognito-idp':
      return one(`cognito-idp:${operation}`, arn('cognito-idp', `userpool/${text('UserPoolId')}`));
    default:
      throw new Error(`認可できないサービス: ${service}`);
  }
};

const handle = async (state: AwsState, request: WireRequest): Promise<Reply> => {
  const credential = /Credential=([^/]+)\/\d+\/([^/]+)\/([^/]+)\//.exec(
    request.headers.authorization ?? '',
  );
  if (!credential) throw new Error('署名のない要求');
  const [, accessKey, region, service] = credential as unknown as string[];
  const principal = state.assumedKeys.has(accessKey!)
    ? 'shbbs-investigation'
    : (principals.getStore() ?? 'unknown');
  const call = decode(service!, region!, request);
  const checked = toRequests(call).map((iamRequest) => ({
    iamRequest,
    denied: !isAllowed(state.policies[principal] ?? [], iamRequest),
  }));
  if (!APPLICATION.has(principal)) {
    for (const { iamRequest, denied } of checked) {
      const { action, resource, context = {} } = iamRequest;
      state.records.push({
        principal,
        service: call.service,
        operation: call.operation,
        action,
        resource,
        context,
        input: call.input,
        denied,
      });
    }
  }
  // 並行する実行が、交互に進むようにする
  await new Promise<void>((resolve) => setImmediate(resolve));

  try {
    const refused = checked.find(({ denied }) => denied);
    if (refused) {
      const code =
        call.protocol === 'json' || call.protocol === 'rest-json'
          ? 'AccessDeniedException'
          : 'AccessDenied';
      throw new AwsError(
        call.service === 'dynamodb' ? 400 : 403,
        code,
        `User: ${arn('sts', `assumed-role/${principal}`)} is not authorized to perform: ${refused.iamRequest.action}`,
      );
    }
    const fault = state.faults.find(
      (f) => f.principal === principal && f.service === service && f.operation === call.operation,
    );
    if (fault) throw new AwsError(fault.status, fault.code, fault.message);
    const { data, status } = execute(state, principal, call);
    return success(call.protocol, data, status);
  } catch (error) {
    if (error instanceof AwsError) return failure(call.protocol, call.service, error);
    // 未知の操作などは、テストの不足なので隠さない
    state.faults.push({
      principal: 'mock',
      service: service!,
      operation: call.operation,
      status: 0,
      code: 'MockError',
      message: String(error),
    });
    throw error;
  }
};

// SDK が渡す要求のうち、使う部分
interface SentRequest {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  query?: Record<string, string>;
  body?: string | Uint8Array;
}

export const installAws = (state: AwsState) => {
  const receive = async ({ method, hostname, path, headers, query = {}, body }: SentRequest) => {
    const reply = await handle(state, {
      method,
      hostname,
      path,
      headers,
      query,
      body: typeof body === 'string' ? body : new TextDecoder().decode(body),
    });
    return {
      response: {
        statusCode: reply.status,
        headers: reply.headers,
        body: Readable.from([Buffer.from(reply.body)]),
      },
    };
  };
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(
    receive as unknown as NodeHttpHandler['handle'],
  );
};
