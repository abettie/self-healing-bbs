import { handle } from '@hono/aws-lambda';
import type { LambdaEvent } from '@hono/aws-lambda';
import { createLogger, SafeError } from '@self-healing-bbs/shared';
import { ApiError, requireAdmin } from '@self-healing-bbs/shared/api';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import { createApp } from './app';
import type { PostStore } from './post-store';

afterEach(() => vi.restoreAllMocks());

const user = { token_use: 'access', sub: 'id-1', username: 'taro' };
const admin = { ...user, 'cognito:groups': '[admin]' };

const call = async (
  path: string,
  { claims, body, base64 }: { claims?: object; body?: string; base64?: boolean } = {},
  setup: (app: ReturnType<typeof createApp>) => void = () => {},
) => {
  // 投稿の経路は呼ばない
  const app = createApp({
    logger: createLogger('test'),
    getSettings: () => Promise.reject(new Error('unused')),
    store: {} as PostStore,
  });
  app.get('/api/admin', requireAdmin, (c) => c.json({ ok: true }));
  setup(app);
  const event = {
    version: '2.0',
    routeKey: 'ANY /api/{proxy+}',
    rawPath: path,
    rawQueryString: '',
    headers: { authorization: 'Bearer dummy-token' },
    body: body === undefined ? null : base64 ? Buffer.from(body).toString('base64') : body,
    isBase64Encoded: base64 ?? false,
    requestContext: {
      requestId: 'api-req-1',
      domainName: 'example.com',
      http: { method: body === undefined ? 'GET' : 'POST', path },
      ...(claims && { authorizer: { jwt: { claims, scopes: null } } }),
    },
  };
  const response = await handle(app)(event as unknown as LambdaEvent);
  return { status: response.statusCode, body: JSON.parse(response.body) as unknown };
};

const errorBody = (code: string) => ({
  error: { code, message: expect.any(String) as string, requestId: 'api-req-1' },
});

describe('認証と認可', () => {
  test('GET /api/me は利用者を返す', async () => {
    expect(await call('/api/me', { claims: user })).toEqual({
      status: 200,
      body: { id: 'id-1', name: 'taro', isAdmin: false },
    });
  });

  test.each([
    ['authorizer がない', undefined],
    ['ID token', { ...user, token_use: 'id' }],
    ['username がない', { token_use: 'access', sub: 'id-1' }],
  ])('%sと 401', async (_, claims) => {
    const output = captureOutput();

    expect(await call('/api/me', { claims })).toEqual({
      status: 401,
      body: errorBody('unauthorized'),
    });
    expect(output.entries()).toMatchObject([
      { level: 'WARN', event: 'access_denied', status: 401, apiRequestId: 'api-req-1' },
    ]);
  });

  test('管理者だけの経路は、一般ユーザに 403、管理者に 200', async () => {
    const output = captureOutput();

    expect(await call('/api/admin', { claims: user })).toEqual({
      status: 403,
      body: errorBody('forbidden'),
    });
    expect(output.entries()).toMatchObject([
      { event: 'access_denied', status: 403, userId: 'id-1', path: '/api/admin' },
    ]);
    expect((await call('/api/admin', { claims: admin })).status).toBe(200);
    expect(
      (await call('/api/admin', { claims: { ...user, 'cognito:groups': ['administrators'] } }))
        .status,
    ).toBe(403);
  });

  test('存在しない path は、未認証なら 401、認証済みなら 404', async () => {
    captureOutput();

    expect((await call('/api/none')).status).toBe(401);
    expect(await call('/api/none', { claims: user })).toEqual({
      status: 404,
      body: errorBody('not_found'),
    });
  });
});

describe('エラー応答と log', () => {
  const secret = 'ひみつの本文 user@example.com';

  const post = (thrower: (text: string) => never, options: { base64?: boolean; body?: string }) =>
    call(
      '/api/posts',
      { claims: user, body: JSON.stringify({ body: secret }), ...options },
      (app) => app.post('/api/posts', async (c) => thrower(await c.req.text())),
    );

  test.each([
    ['JSON.parse の例外', (text: string): never => JSON.parse(`x${text}`) as never, false],
    [
      '本文を message に含む例外',
      (text: string): never => {
        throw new Error(text);
      },
      true,
    ],
    [
      'Error でない値',
      (text: string): never => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw text;
      },
      false,
    ],
  ])('%sは 500 にし、内容を出さない', async (_, thrower, base64) => {
    const output = captureOutput();

    expect(await post(thrower, { base64 })).toEqual({
      status: 500,
      body: errorBody('internal_error'),
    });

    expect(output.text()).not.toMatch(/ひみつ|example\.com|dummy-token/);
    expect(output.entries()).toHaveLength(1);
    expect(output.entries()[0]).toMatchObject({
      level: 'ERROR',
      event: 'request_failed',
      method: 'POST',
      path: '/api/posts',
      userId: 'id-1',
      apiRequestId: 'api-req-1',
      input: { type: 'object', fields: { body: { type: 'string', length: secret.length } } },
    });
  });

  test('JSON でない body は、文字列として特徴を出す', async () => {
    const output = captureOutput();

    await post(
      () => {
        throw new SafeError('safe');
      },
      { body: 'ひみつ' },
    );

    expect(output.entries()[0]).toMatchObject({ input: { type: 'string', length: 3 } });
  });

  test.each([
    [new ApiError(400, 'bad_request', '表題が長すぎます'), 400, '表題が長すぎます'],
    [new HTTPException(400, { message: 'internal detail' }), 400, '入力内容に誤りがあります'],
    [new HTTPException(503, { message: 'internal detail' }), 500, 'サーバーでエラーが発生しました'],
  ])('%s の応答', async (error, status, message) => {
    captureOutput();

    const response = await call('/api/fail', { claims: user }, (app) =>
      app.get('/api/fail', () => {
        throw error;
      }),
    );

    expect(response).toMatchObject({ status, body: { error: { message } } });
  });
});
