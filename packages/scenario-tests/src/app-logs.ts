// log は手で書かず、実際の bbs-api と probe を動かして作る。HTTP API の判定だけを真似る
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle } from '@hono/aws-lambda';
import { awsClientConfig, createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import type { Context } from 'aws-lambda';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../../apps/bbs-api/src/app';
import { createPostStore } from '../../../apps/bbs-api/src/post-store';
import type { PostStore } from '../../../apps/bbs-api/src/post-store';
import { createGetSettings } from '../../../apps/bbs-api/src/settings';
import { createHandler as createProbe } from '../../../apps/probe/src/probe';
import { principals } from './aws';
import {
  API_ID,
  BBS_URL,
  CLIENT_ID,
  CONFIG_PATH,
  CREDENTIALS_PARAMETER,
  LOG_GROUPS,
  POSTS_TABLE,
  USER_POOL_ID,
} from './state';
import type { AwsState } from './state';

export const REPOSITORY = fileURLToPath(new URL('../../../', import.meta.url));

// source map の相対 path は /var/task から解決されるので、Lambda の stack はこの形になる
const toLambdaPaths = (line: string) =>
  line
    .replaceAll('file://', '')
    .replaceAll(`${REPOSITORY}apps/bbs-api/src/`, '/var/src/')
    .replaceAll(`${REPOSITORY}apps/probe/src/`, '/var/src/')
    .replaceAll(REPOSITORY, '/');

export const USER = { id: '0b7e9a52-1111-4c1e-9d5a-2f0d7c3b9a10', name: 'example-user' };
export const PROBE_USER = { id: '5d2c8f14-2222-4b7a-8e3c-6a1f0e9d4b22', name: 'shbbs-probe' };

export const INTEGRATION_ERRORS = {
  throttled: 'The Lambda function is being throttled',
  forbidden:
    "The IAM role configured on the integration or API Gateway doesn't have permissions to call the integration. Check the permissions and try again.",
};

export interface Visit {
  method: string;
  path: string;
  body?: object;
  user?: { id: string; name: string };
}

/** F-6 の潜在バグ。ソースの複製に足す行と同じ処理 */
export type Decorate = (store: PostStore) => PostStore;

export const createBoard = (state: AwsState, output: string[], accessKeys: string[]) => {
  let requests = 0;
  let consumed = output.length;
  const deployed = { decorate: ((store) => store) as Decorate };

  const log = (group: string, message: string, timestamp = Date.now()) =>
    state.logs.get(group)!.push({ timestamp, message });
  const metric = (namespace: string, metricName: string, dimension: string, value = 1) =>
    state.metrics.push({ namespace, metricName, dimension, time: Date.now(), value });

  // logger の出力を、service ごとの log group に移す
  const drain = () => {
    for (const line of output.slice(consumed).join('').split('\n')) {
      if (!line.startsWith('{')) continue;
      const entry = JSON.parse(line) as { service?: string; event?: string; timestamp: string };
      const group =
        entry.service === 'bbs-api'
          ? LOG_GROUPS.bbs_api
          : entry.service === 'probe'
            ? LOG_GROUPS.probe
            : undefined;
      if (!group) continue;
      log(group, toLambdaPaths(line), Date.parse(entry.timestamp));
      if (entry.event === 'dynamodb_error') metric('SelfHealingBbs', 'DynamoDbErrors', '');
    }
    consumed = output.length;
  };

  const runBbsApi = (requestId: string, { method, path, body, user = USER }: Visit) =>
    principals.run('shbbs-bbs-api', async () => {
      const logger = createLogger('bbs-api');
      const client = new DynamoDBClient(awsClientConfig);
      logDynamoDbErrors(client, logger);
      const store = createPostStore({
        client: DynamoDBDocumentClient.from(client),
        tableName: POSTS_TABLE,
      });
      const app = createApp({
        logger,
        getSettings: createGetSettings({
          ssmClient: new SSMClient(awsClientConfig),
          path: CONFIG_PATH,
        }),
        store: deployed.decorate(store),
      });
      const event = {
        version: '2.0',
        routeKey: 'ANY /api/{proxy+}',
        rawPath: path,
        rawQueryString: '',
        headers: { 'content-type': 'application/json' },
        requestContext: {
          requestId,
          domainName: `${API_ID}.execute-api.ap-northeast-1.amazonaws.com`,
          http: { method, path, protocol: 'HTTP/1.1', sourceIp: '192.0.2.20' },
          authorizer: {
            jwt: { claims: { token_use: 'access', sub: user.id, username: user.name } },
          },
        },
        body: body && JSON.stringify(body),
        isBase64Encoded: false,
      };
      const context = {
        functionName: 'shbbs-bbs-api',
        functionVersion: state.functions['bbs-api'].version,
        awsRequestId: requestId,
        memoryLimitInMB: '256',
        invokedFunctionArn:
          'arn:aws:lambda:ap-northeast-1:123456789012:function:shbbs-bbs-api:live',
      } as Context;
      const lambda = handle(app);
      return (await lambda(event as unknown as Parameters<typeof lambda>[0], context)) as {
        statusCode: number;
        body: string;
      };
    });

  const visit = async (request: Visit) => {
    requests += 1;
    const requestId = `req${String(requests).padStart(9, '0')}=`;
    const fn = state.functions['bbs-api'];
    const routed = state.routes.length > 0;
    let status = 404;
    let body = '{"message":"Not Found"}';
    let integrationError = '-';
    let integrated = false;

    if (routed && !fn.permissions) {
      status = 500;
      integrationError = INTEGRATION_ERRORS.forbidden;
    } else if (routed && fn.reservedConcurrency === 0) {
      status = 503;
      integrationError = INTEGRATION_ERRORS.throttled;
      metric('AWS/Lambda', 'Throttles', 'shbbs-bbs-api');
    } else if (routed) {
      const response = await runBbsApi(requestId, request);
      ({ statusCode: status, body } = response);
      integrated = true;
      metric('AWS/Lambda', 'Invocations', 'shbbs-bbs-api');
      metric('AWS/Lambda', 'Duration', 'shbbs-bbs-api', 40);
      metric('AWS/Lambda', 'ConcurrentExecutions', 'shbbs-bbs-api');
      drain();
    }

    metric('AWS/ApiGateway', 'Count', API_ID);
    metric('AWS/ApiGateway', 'Latency', API_ID, integrated ? 60 : 5);
    if (status >= 500) metric('AWS/ApiGateway', '5xx', API_ID);
    else if (status >= 400) metric('AWS/ApiGateway', '4xx', API_ID);
    // key は infra/locals.tf の format と同じにする
    const entry: Record<string, string> = Object.fromEntries(accessKeys.map((key) => [key, '-']));
    Object.assign(entry, {
      requestId,
      requestTime: new Date().toISOString(),
      httpMethod: request.method,
      path: request.path,
      routeKey: routed ? 'ANY /api/{proxy+}' : '-',
      status: String(status),
      responseLatency: '60',
      integrationStatus: integrated ? '200' : '-',
      integrationError,
      userId: (request.user ?? USER).id,
    });
    log(LOG_GROUPS.bbs_api_access, JSON.stringify(entry));
    return { status, body, requestId };
  };

  /** 外形監視を 1 回動かす。成功したら true */
  const probe = () =>
    principals.run('shbbs-probe', async () => {
      const handler = createProbe({
        config: {
          bbsUrl: BBS_URL,
          userPoolId: USER_POOL_ID,
          userPoolClientId: CLIENT_ID,
          credentialsParameter: CREDENTIALS_PARAMETER,
        },
        logger: createLogger('probe'),
        cognitoClient: new CognitoIdentityProviderClient(awsClientConfig),
        ssmClient: new SSMClient(awsClientConfig),
        fetch: async (url, init) => {
          const { status, body, requestId } = await visit({
            method: init!.method!,
            path: new URL(url).pathname,
            body: init?.body ? (JSON.parse(init.body as string) as object) : undefined,
            user: PROBE_USER,
          });
          return new Response(status === 204 ? null : body, {
            status,
            headers: { 'apigw-requestid': requestId },
          });
        },
      });
      metric('AWS/Lambda', 'Invocations', 'shbbs-probe');
      let ok = true;
      try {
        await handler();
      } catch {
        ok = false;
        metric('AWS/Lambda', 'Errors', 'shbbs-probe');
      }
      drain();
      return ok;
    });

  return { visit, probe, deployed };
};
