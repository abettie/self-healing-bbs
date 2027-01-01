import { describe, expect, test, vi } from 'vitest';
import { ClaudeError, createClaude } from './claude';
import type { MessageRequest } from './claude';
import { API_KEY } from './test-support';

const request: MessageRequest = {
  model: 'claude-opus-5-6',
  max_tokens: 6000,
  messages: [{ role: 'user', content: 'こんにちは' }],
};
const options = () => ({ signal: new AbortController().signal, timeout: 1000 });

const json = (body: object, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'request-id': 'req_123', ...headers },
  });

const setup = (respond: () => Response | Promise<Response>) => {
  const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(respond()));
  return {
    claude: createClaude({ apiKey: API_KEY, fetch }),
    fetch,
  };
};

const urlOf = (input: Parameters<typeof globalThis.fetch>[0]) =>
  input instanceof Request ? input.url : input.toString();

const errorOf = async (call: Promise<unknown>) => {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ClaudeError);
  return error as ClaudeError;
};

test('API key を header に付け、固定の接続先に送る', async () => {
  vi.stubEnv('ANTHROPIC_BASE_URL', 'https://evil.example');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'token-from-env');
  const { claude, fetch } = setup(() => json({ stop_reason: 'end_turn', content: [] }));

  await claude.createMessage(request, options());

  const [url, init] = fetch.mock.calls[0]!;
  expect(urlOf(url)).toBe('https://api.anthropic.com/v1/messages');
  const headers = new Headers(init!.headers);
  // SDK 1.25 は API key を Bearer として送る。環境変数の token は使わない
  expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
  expect(JSON.parse(init!.body as string)).toEqual(request);
  vi.unstubAllEnvs();
});

test('token 数を数える', async () => {
  const { claude, fetch } = setup(() => json({ input_tokens: 42 }));
  const { model, messages } = request;

  await expect(claude.countTokens({ model, messages }, options())).resolves.toBe(42);

  expect(urlOf(fetch.mock.calls[0]![0])).toBe('https://api.anthropic.com/v1/messages/count_tokens');
});

describe('例外の変換', () => {
  test.each([
    [400, 'API_BAD_REQUEST', 'NONE', false],
    [401, 'API_AUTHENTICATION', 'NONE', false],
    [402, 'API_BILLING', 'NONE', false],
    [403, 'API_AUTHENTICATION', 'NONE', false],
    [404, 'API_BAD_REQUEST', 'NONE', false],
    [408, 'API_UNAVAILABLE', 'UNKNOWN', true],
    [409, 'API_UNAVAILABLE', 'NONE', true],
    [429, 'API_RATE_LIMITED', 'NONE', true],
    [500, 'API_UNAVAILABLE', 'UNKNOWN', true],
    [529, 'API_UNAVAILABLE', 'NONE', true],
  ])('%d は %s、課金 %s、再試行 %s', async (status, failureReason, billable, retryable) => {
    const { claude, fetch } = setup(() =>
      json({ type: 'error', error: { type: 'x', message: `SECRET ${API_KEY}` } }, status, {
        'retry-after': '2',
        'x-should-retry': 'true',
      }),
    );

    const error = await errorOf(claude.createMessage(request, options()));

    expect(error).toMatchObject({
      status,
      failureReason,
      billable,
      retryable,
      requestId: 'req_123',
      retryAfterMs: 2000,
    });
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify([error, error.message, error.stack])).not.toContain('SECRET');
    // SDK は再試行しない
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('接続の失敗は、課金の可能性があり、再試行できる', async () => {
    const { claude, fetch } = setup(() => Promise.reject(new TypeError('fetch failed')));

    const error = await errorOf(claude.createMessage(request, options()));

    expect(error).toMatchObject({
      failureReason: 'API_UNAVAILABLE',
      billable: 'UNKNOWN',
      retryable: true,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('中断も同じ扱い', async () => {
    const { claude } = setup(() => json({}));
    const error = await errorOf(
      claude.createMessage(request, { signal: AbortSignal.abort(), timeout: 1000 }),
    );
    expect(error).toMatchObject({ billable: 'UNKNOWN', retryable: true });
  });
});
