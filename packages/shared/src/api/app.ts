import type { Logger } from '@aws-lambda-powertools/logger';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, Context } from 'aws-lambda';
import { Hono } from 'hono';
import type { Context as HonoContext, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { describeInput, describeText } from '../describe-input';
import { parseUser } from './auth';
import type { User } from './auth';

export interface ApiEnv {
  Bindings: {
    event: APIGatewayProxyEventV2WithJWTAuthorizer;
    requestContext: APIGatewayProxyEventV2WithJWTAuthorizer['requestContext'];
    lambdaContext?: Context;
  };
  Variables: { user: User };
}

const ERRORS = {
  400: { code: 'bad_request', message: '入力内容に誤りがあります' },
  401: { code: 'unauthorized', message: '認証できません' },
  403: { code: 'forbidden', message: 'この操作を行う権限がありません' },
  404: { code: 'not_found', message: '対象が見つかりません' },
  500: { code: 'internal_error', message: 'サーバーでエラーが発生しました' },
} as const;

/** 利用者に返してよい失敗。message はそのまま応答に入る。 */
export class ApiError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;

  constructor(status: ContentfulStatusCode, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export const apiError = (status: keyof typeof ERRORS): ApiError =>
  new ApiError(status, ERRORS[status].code, ERRORS[status].message);

export const requireAdmin: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (!c.get('user').isAdmin) throw apiError(403);
  await next();
};

// hono の例外の message は内部の情報を含みうるので、status だけを引き継ぐ
const fromHttpException = ({ status }: HTTPException): ApiError | undefined => {
  if (status >= 500) return undefined;
  const { code, message } = status in ERRORS ? ERRORS[status as keyof typeof ERRORS] : ERRORS[400];
  return new ApiError(status, code, message);
};

const describeBody = (event: ApiEnv['Bindings']['event'] | undefined) => {
  if (!event?.body) return undefined;
  const text = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return describeInput(JSON.parse(text));
  } catch {
    return describeText(text);
  }
};

const respond = (c: HonoContext<ApiEnv>, { status, code, message }: ApiError) =>
  c.json({ error: { code, message, requestId: c.env.event?.requestContext.requestId } }, status);

/** 認証とエラー応答を備えた API の土台を作る。経路は呼び出し側が足す。 */
export const createApi = ({ logger }: { logger: Logger }): Hono<ApiEnv> => {
  const app = new Hono<ApiEnv>();

  app.use('*', async (c, next) => {
    logger.resetKeys();
    if (c.env.lambdaContext) logger.addContext(c.env.lambdaContext);
    logger.appendKeys({ apiRequestId: c.env.event?.requestContext.requestId });

    const user = parseUser(c.env.event?.requestContext.authorizer?.jwt?.claims);
    if (!user) throw apiError(401);
    c.set('user', user);
    await next();
  });

  app.notFound((c) => respond(c, apiError(404)));

  app.onError((error, c) => {
    const known =
      error instanceof ApiError
        ? error
        : error instanceof HTTPException
          ? fromHttpException(error)
          : undefined;
    const request = {
      method: c.req.method,
      path: c.req.path,
      userId: (c.get('user') as User | undefined)?.id,
    };

    if (!known) {
      logger.error('Request failed', {
        event: 'request_failed',
        ...request,
        error,
        input: describeBody(c.env.event),
      });
      return respond(c, apiError(500));
    }

    if (known.status === 401 || known.status === 403) {
      logger.warn('Access denied', { event: 'access_denied', ...request, status: known.status });
    }
    return respond(c, known);
  });

  return app;
};
