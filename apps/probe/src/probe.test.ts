import { inspect } from 'node:util';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createLogger } from '@self-healing-bbs/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import { cognitoClientConfig } from './login';
import { ProbeError } from './probe-error';
import { createHandler, PROBE_BODY, PROBE_TITLE } from './probe';

const USERNAME = 'probe-user-name';
const PASSWORD = 'Pr0be-pass-word';
const EMAIL = 'probe@example.com';
const TOKEN = 'access-token-value';
const SECRETS = [USERNAME, PASSWORD, EMAIL, TOKEN, PROBE_TITLE, PROBE_BODY];

const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NEW_ID = id(999);

interface FakePost {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  canDelete: boolean;
}

const postOf = (n: number, overrides: Partial<FakePost> = {}): FakePost => ({
  id: id(n),
  title: PROBE_TITLE,
  body: PROBE_BODY,
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  canDelete: true,
  ...overrides,
});

type Fault = Response | 'network' | 'hang' | 'hang-body' | undefined;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'apigw-requestid': 'req-abc' } });

const createBoard = () => {
  const posts = new Map<string, FakePost>();
  const calls: string[] = [];
  const state: { fault: (call: string) => Fault } = { fault: () => undefined };

  const respond = (method: string, path: string, body: string | undefined): Response => {
    if (method === 'GET' && path === '/api/threads') {
      return json(200, {
        threads: [...posts.values()].map(({ id, title, createdAt, canDelete }) => ({
          id,
          title,
          createdAt,
          canDelete,
          replyCount: 0,
        })),
        nextCursor: null,
      });
    }
    if (method === 'POST' && path === '/api/threads') {
      const input = JSON.parse(body!) as { title: string; body: string };
      posts.set(NEW_ID, postOf(999, { ...input, createdAt: new Date().toISOString() }));
      return json(201, { thread: { id: NEW_ID, ...input } });
    }
    const post = posts.get(path.split('/').pop()!);
    if (!post) return json(404, {});
    if (method === 'GET') return json(200, { thread: post, replies: [] });
    posts.delete(post.id);
    return new Response(null, { status: 204 });
  };

  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    const url = input as URL;
    const call = `${init!.method} ${url.pathname}`;
    calls.push(call);
    expect(url.origin).toBe('https://bbs.example.com');
    expect(init!.redirect).toBe('error');
    expect(new Headers(init!.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);

    const fault = state.fault(call);
    const aborted = new Promise<never>((_, reject) => {
      init!.signal!.addEventListener('abort', () =>
        reject(new DOMException(`aborted ${USERNAME}`, 'AbortError')),
      );
    });
    if (fault === 'network') return Promise.reject(new TypeError(`fetch failed ${EMAIL}`));
    if (fault === 'hang') return aborted;
    if (fault === 'hang-body') {
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, 'text', { value: () => aborted });
      return Promise.resolve(response);
    }
    return Promise.resolve(
      fault ?? respond(init!.method!, url.pathname, init!.body as string | undefined),
    );
  });

  return { posts, calls, state, fetch };
};

const awsReply = (statusCode: number, body: unknown) =>
  Promise.resolve({
    response: { statusCode, headers: {}, body: Buffer.from(JSON.stringify(body)) },
  });

const awsOptions = {
  region: 'ap-northeast-1',
  credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
};

const setup = ({
  parameter = JSON.stringify({ username: USERNAME, password: PASSWORD }),
  ssmError,
  auth = { AuthenticationResult: { AccessToken: TOKEN } },
  authError,
}: {
  parameter?: string;
  ssmError?: string;
  auth?: object;
  authError?: string;
} = {}) => {
  const board = createBoard();
  const ssm = vi.fn(() =>
    ssmError
      ? awsReply(400, { __type: ssmError, message: `${USERNAME} ${PASSWORD}` })
      : awsReply(200, { Parameter: { Name: '/p', Value: parameter } }),
  );
  const cognito = vi.fn<(request: { body?: unknown }) => ReturnType<typeof awsReply>>(() =>
    authError
      ? awsReply(400, { __type: authError, message: `${USERNAME} ${PASSWORD} ${EMAIL}` })
      : awsReply(200, auth),
  );
  const output = captureOutput();
  const handler = createHandler({
    config: {
      bbsUrl: 'https://bbs.example.com',
      userPoolId: 'ap-northeast-1_pool',
      userPoolClientId: 'client-id',
      credentialsParameter: '/p',
    },
    logger: createLogger('probe'),
    ssmClient: new SSMClient({ ...awsOptions, requestHandler: { handle: ssm } }),
    cognitoClient: new CognitoIdentityProviderClient({
      ...cognitoClientConfig,
      ...awsOptions,
      requestHandler: { handle: cognito },
    }),
    fetch: board.fetch,
  });

  // 失敗を受け取り、log と例外のどちらにも秘密情報と投稿の内容がないことを確かめる
  const fail = async (running: Promise<unknown> = handler()) => {
    const error = await running.then(
      () => expect.unreachable('成功した'),
      (e: unknown) => e as ProbeError,
    );
    expect(error).toBeInstanceOf(ProbeError);
    expect(error.cause).toBeUndefined();
    const exposed = `${output.text()}\n${inspect(error, { depth: 10, showHidden: true })}\n${JSON.stringify(error)}`;
    for (const secret of SECRETS) expect(exposed).not.toContain(secret);
    const entry = output.entries().at(-1)!;
    expect(entry).toMatchObject({
      level: 'ERROR',
      message: 'Probe failed',
      event: 'probe_failed',
      stage: error.stage,
      reason: error.reason,
    });
    expect(error.message).toBe(`Probe failed at ${error.stage}: ${error.reason}`);
    return { error, entry };
  };

  return { ...board, handler, fail, output, ssm, cognito };
};

const DETAIL = `GET /api/threads/${NEW_ID}`;
const DELETE = `DELETE /api/threads/${NEW_ID}`;
const ALL_CALLS = ['GET /api/threads', 'POST /api/threads', DETAIL, DELETE];

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('成功', () => {
  test('API を 4 回だけ呼び、作った投稿を残さず、log を 1 行出す', async () => {
    const { handler, calls, posts, output, cognito } = setup();

    await expect(handler()).resolves.toEqual({ ok: true });

    expect(calls).toEqual(ALL_CALLS);
    expect(posts.size).toBe(0);
    expect(output.entries()).toHaveLength(1);
    expect(output.entries()[0]).toMatchObject({
      level: 'INFO',
      message: 'Probe succeeded',
      event: 'probe_succeeded',
      durationMs: 0,
      cleanedUp: 0,
    });
    for (const secret of SECRETS) expect(output.text()).not.toContain(secret);
    expect(JSON.parse(String(cognito.mock.calls[0]![0].body))).toEqual({
      UserPoolId: 'ap-northeast-1_pool',
      ClientId: 'client-id',
      AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME, PASSWORD },
    });
  });

  test('認証情報は 10 分 cache し、ログインは毎回する', async () => {
    const { handler, ssm, cognito } = setup();

    await handler();
    vi.advanceTimersByTime(599_000);
    await handler();
    expect(ssm).toHaveBeenCalledTimes(1);
    expect(cognito).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(2_000);
    await handler();
    expect(ssm).toHaveBeenCalledTimes(2);
  });
});

describe('認証情報とログイン', () => {
  test.each([
    'REPLACE_ME',
    `{"username":"${USERNAME}","password":""}`,
    `{"username":"${USERNAME}"}`,
    `{"username":"${USERNAME}","password":"${PASSWORD}"`,
    'null',
  ])('認証情報が %j なら失敗する', async (parameter) => {
    const { fail, cognito } = setup({ parameter });

    const { error } = await fail();

    expect(error).toMatchObject({
      stage: 'credentials',
      reason: 'credentials are not registered or invalid',
    });
    expect(cognito).not.toHaveBeenCalled();
  });

  test('SSM の失敗は、SDK の例外の name を理由にする', async () => {
    const { fail } = setup({ ssmError: 'AccessDeniedException' });

    const { error } = await fail();

    expect(error).toMatchObject({ stage: 'credentials', reason: 'AccessDeniedException' });
  });

  test('ログインの失敗は、SDK の例外の name を理由にする', async () => {
    const { fail, calls } = setup({ authError: 'NotAuthorizedException' });

    const { error, entry } = await fail();

    expect(error).toMatchObject({ stage: 'login', reason: 'NotAuthorizedException' });
    expect(entry.error).toMatchObject({ name: 'NotAuthorizedException', httpStatusCode: 400 });
    expect(calls).toEqual([]);
  });

  test('challenge が返ったら、名前を log に出して失敗する', async () => {
    const { fail } = setup({ auth: { ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: 's' } });

    const { error, entry } = await fail();

    expect(error).toMatchObject({ stage: 'login', reason: 'login challenge' });
    expect(entry.challengeName).toBe('NEW_PASSWORD_REQUIRED');
  });

  test('access token がなければ失敗する', async () => {
    const { fail } = setup({ auth: {} });

    const { error } = await fail();

    expect(error).toMatchObject({ stage: 'login', reason: 'unexpected response' });
  });
});

describe('API の失敗', () => {
  test.each([
    ['list', 'GET /api/threads', 1],
    ['create', 'POST /api/threads', 2],
    ['detail', DETAIL, 4],
    ['delete', DELETE, 4],
  ])('%s の 5xx はやり直さない', async (stage, target, count) => {
    const { fail, state, calls } = setup();
    state.fault = (call) => (call === target ? json(500, { message: PROBE_BODY }) : undefined);

    const { error, entry } = await fail();

    expect(error).toMatchObject({ stage, reason: 'HTTP 500', status: 500 });
    expect(entry).toMatchObject({ status: 500, apiRequestId: 'req-abc' });
    expect(entry).not.toHaveProperty('deleteFailed');
    expect(calls).toEqual(ALL_CALLS.slice(0, count));
  });

  test.each([
    ['list', 'GET /api/threads', () => new Response(`<html>${PROBE_TITLE}</html>`)],
    ['list', 'GET /api/threads', () => json(200, { threads: [{ title: PROBE_TITLE }] })],
    ['create', 'POST /api/threads', () => json(201, { thread: { title: PROBE_TITLE } })],
    ['detail', DETAIL, () => new Response(`<html>${PROBE_BODY}</html>`)],
    [
      'detail',
      DETAIL,
      () => json(200, { thread: postOf(999, { body: `${PROBE_BODY}!` }), replies: [] }),
    ],
    [
      'detail',
      DETAIL,
      () => json(200, { thread: postOf(999, { title: `${PROBE_TITLE}!` }), replies: [] }),
    ],
    ['detail', DETAIL, () => json(200, { thread: postOf(998), replies: [] })],
    ['detail', DETAIL, () => json(200, { thread: postOf(999) })],
  ])('%s の想定外の応答は失敗にする（%#）', async (stage, target, response) => {
    const { fail, state, posts } = setup();
    state.fault = (call) => (call === target ? response() : undefined);

    const { error } = await fail();

    expect(error).toMatchObject({ stage, reason: 'unexpected response' });
    expect(posts.size).toBe(0);
  });

  test('作成の応答が送った内容と違えば、削除してから失敗にする', async () => {
    const { fail, state, calls } = setup();
    state.fault = (call) =>
      call === 'POST /api/threads'
        ? json(201, { thread: { id: NEW_ID, title: 'other', body: PROBE_BODY } })
        : call === DELETE
          ? new Response(null, { status: 204 })
          : undefined;

    const { error } = await fail();

    expect(error).toMatchObject({ stage: 'create', reason: 'unexpected response' });
    expect(calls).toEqual(['GET /api/threads', 'POST /api/threads', DELETE]);
  });

  test('detail の後の削除も失敗したら、detail の失敗と deleteFailed を出し、次に消し直す', async () => {
    const { handler, fail, state, calls, posts, output } = setup();
    state.fault = (call) => (call === DETAIL || call === DELETE ? json(503, {}) : undefined);

    const { error, entry } = await fail();

    expect(error).toMatchObject({ stage: 'detail', reason: 'HTTP 503' });
    expect(entry.deleteFailed).toBe(true);
    expect(output.entries()).toHaveLength(1);

    state.fault = () => undefined;
    calls.length = 0;
    // 作ったばかりでも、削除に失敗して覚えているものは消す
    await handler();

    expect(calls).toEqual(['GET /api/threads', DELETE, ...ALL_CALLS.slice(1)]);
    expect(posts.size).toBe(0);
    expect(output.entries().at(-1)).toMatchObject({ cleanedUp: 1 });
  });
});

describe('通信の失敗と timeout', () => {
  test.each(['GET /api/threads', 'POST /api/threads', DETAIL, DELETE])(
    '%s の通信の失敗が 1 回なら成功する',
    async (target) => {
      const { handler, state, calls } = setup();
      let failed = false;
      state.fault = (call) => {
        if (call !== target || failed) return undefined;
        failed = true;
        return 'network';
      };

      await expect(handler()).resolves.toEqual({ ok: true });
      expect(calls).toHaveLength(5);
    },
  );

  test('通信の失敗が 2 回なら失敗する', async () => {
    const { fail, state, calls } = setup();
    state.fault = () => 'network';

    const { error, entry } = await fail();

    expect(error).toMatchObject({ stage: 'list', reason: 'network error' });
    expect(entry.error).toMatchObject({ name: 'TypeError' });
    expect(calls).toHaveLength(2);
  });

  test('1 回 7 秒で打ち切り、1 回だけやり直す', async () => {
    const { fail, state, calls } = setup();
    state.fault = () => 'hang';
    const failed = fail();

    await vi.advanceTimersByTimeAsync(6_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7_001);

    const { error, entry } = await failed;
    expect(error).toMatchObject({ stage: 'list', reason: 'timeout' });
    expect(entry.durationMs).toBe(14_000);
    expect(calls).toHaveLength(2);
  });

  test('本文の timeout は、応答が返った後なのでやり直さない', async () => {
    const { fail, state, calls } = setup();
    state.fault = () => 'hang-body';
    const failed = fail();

    await vi.advanceTimersByTimeAsync(7_000);

    const { error } = await failed;
    expect(error).toMatchObject({ stage: 'list', reason: 'timeout', status: 200 });
    expect(calls).toHaveLength(1);
  });

  test('全体の 25 秒の期限を過ぎたらやり直さず、削除に失敗した投稿を覚える', async () => {
    const { handler, fail, state, calls, posts } = setup();
    const slow = new Set(['GET /api/threads', 'POST /api/threads']);
    // list と作成は 1 回目が timeout してやり直しで通り、detail は応答しない
    state.fault = (call) => (slow.delete(call) || call === DETAIL ? 'hang' : undefined);
    const failed = fail();

    await vi.advanceTimersByTimeAsync(25_000);

    const { error, entry } = await failed;
    expect(error).toMatchObject({ stage: 'detail', reason: 'timeout' });
    expect(entry).toMatchObject({ durationMs: 25_000, deleteFailed: true });
    // detail の 2 回目は残りの 4 秒で打ち切り、削除の要求は送れない
    expect(calls.filter((call) => call === DETAIL)).toHaveLength(2);
    expect(calls).not.toContain(DELETE);

    state.fault = () => undefined;
    await handler();
    expect(posts.size).toBe(0);
  });

  test('やり直した削除の 404 は成功にする', async () => {
    const { handler, state, posts } = setup();
    let failed = false;
    state.fault = (call) => {
      if (call !== DELETE || failed) return undefined;
      failed = true;
      // 1 回目は届いたが、応答が失われた
      posts.delete(NEW_ID);
      return 'network';
    };

    await expect(handler()).resolves.toEqual({ ok: true });
  });

  test('最初の削除への 404 は失敗にする', async () => {
    const { fail, state } = setup();
    state.fault = (call) => (call === DELETE ? json(404, {}) : undefined);

    const { error } = await fail();

    expect(error).toMatchObject({ stage: 'delete', reason: 'HTTP 404' });
  });
});

describe('残りの片付け', () => {
  test('古い監視の投稿だけを消してから作成する', async () => {
    const { handler, posts, calls, output } = setup();
    for (const post of [
      postOf(1),
      postOf(2),
      postOf(3, { canDelete: false }),
      postOf(4, { title: `${PROBE_TITLE} ` }),
      postOf(5, { createdAt: new Date(Date.now() - 30_000).toISOString() }),
    ]) {
      posts.set(post.id, post);
    }

    await handler();

    expect(calls.slice(0, 4)).toEqual([
      'GET /api/threads',
      `DELETE /api/threads/${id(1)}`,
      `DELETE /api/threads/${id(2)}`,
      'POST /api/threads',
    ]);
    expect([...posts.keys()]).toEqual([id(3), id(4), id(5)]);
    expect(output.entries()[0]).toMatchObject({ cleanedUp: 2 });
  });

  test.each([
    [500, 'HTTP 500'],
    [404, 'HTTP 404'],
  ])('一覧にある投稿の削除が %i なら失敗にし、作成しない', async (status, reason) => {
    const { fail, state, posts, calls } = setup();
    posts.set(id(1), postOf(1));
    state.fault = (call) => (call.startsWith('DELETE') ? json(status, {}) : undefined);

    const { error } = await fail();

    expect(error).toMatchObject({ stage: 'cleanup', reason });
    expect(calls).not.toContain('POST /api/threads');
  });

  test('覚えた投稿が一覧になければ、404 も成功にして忘れる', async () => {
    const { handler, fail, state, posts, calls } = setup();
    state.fault = (call) => (call === DELETE ? json(500, {}) : undefined);
    await fail();

    state.fault = () => undefined;
    posts.clear();
    calls.length = 0;
    await handler();
    expect(calls).toEqual(['GET /api/threads', DELETE, ...ALL_CALLS.slice(1)]);

    calls.length = 0;
    await handler();
    expect(calls).toEqual(ALL_CALLS);
  });

  test('覚えた投稿を消せない間は、作成しない', async () => {
    const { fail, state, calls } = setup();
    state.fault = (call) => (call === DELETE ? json(500, {}) : undefined);
    await fail();
    calls.length = 0;

    const { error } = await fail();

    expect(error).toMatchObject({ stage: 'cleanup', reason: 'HTTP 500' });
    expect(calls).toEqual(['GET /api/threads', DELETE]);
  });
});
