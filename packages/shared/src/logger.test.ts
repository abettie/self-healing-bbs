import { afterEach, expect, test, vi } from 'vitest';
import { createLogger } from './logger';
import { SafeError } from './safe-error';
import { captureOutput } from './test-support';

afterEach(() => vi.restoreAllMocks());

const secret = 'ひみつの本文';
const failure = () =>
  Object.assign(new Error(`failed: ${secret}\n    at /${secret}:1:1`), {
    item: { note: secret },
    CancellationReasons: [{ Item: secret }],
  });

test.each([
  ['{ error }', (error: Error) => ['x', { error }] as const],
  ['第 2 引数', (error: Error) => ['x', error] as const],
  ['第 1 引数', (error: Error) => [error as unknown as string] as const],
  ['入れ子', (error: Error) => ['x', { detail: { list: [error] } }] as const],
  [
    'toJSON を持つ例外',
    (error: Error) => ['x', { error: Object.assign(error, { toJSON: () => secret }) }] as const,
  ],
])('%s で渡しても message と独自の property を出さない', (_, args) => {
  const output = captureOutput();

  const [first, ...rest] = args(failure());
  createLogger('test').error(first, ...rest);

  expect(output.text()).not.toContain(secret);
  expect(output.text()).toContain('logger.test.ts');
  expect(output.entries()).toHaveLength(1);
});

test('関数名のない async の stack の行も出す', () => {
  const output = captureOutput();
  const error = new Error(secret);
  error.stack = `Error: ${secret}\n    at async file:///var/task/index.mjs:10:5`;

  createLogger('test').error('x', { error });

  expect(output.entries()[0]).toHaveProperty('error.stack', [
    '    at async file:///var/task/index.mjs:10:5',
  ]);
});

test('例外の名前、位置、AWS の情報、原因を出す', () => {
  const output = captureOutput();
  const cause = Object.assign(new TypeError(secret), {
    $metadata: { httpStatusCode: 400, requestId: 'req-1' },
    Code: 'AccessDeniedException',
  });

  createLogger('test')
    .createChild()
    .error('x', { error: new SafeError('safe message', { cause }) });

  expect(output.text()).not.toContain(secret);
  expect(output.entries()[0]?.error).toMatchObject({
    name: 'SafeError',
    message: 'safe message',
    location: expect.stringContaining('logger.test.ts') as string,
    cause: {
      name: 'TypeError',
      code: 'AccessDeniedException',
      httpStatusCode: 400,
      awsRequestId: 'req-1',
    },
  });
});

test('cause は循環しても 3 段で止まる', () => {
  const output = captureOutput();
  const error = new Error('a');
  error.cause = new Error('b', { cause: new Error('c', { cause: error }) });

  createLogger('test').error('x', { error });

  expect(output.entries()[0]).toHaveProperty('error.cause.cause.name', 'Error');
  expect(output.entries()[0]).not.toHaveProperty('error.cause.cause.cause');
});

test('項目と文字列の秘密情報を置き換える', () => {
  const output = captureOutput();

  createLogger('test').info('to user@example.com', { password: 'p4ss', body: 'text' });

  expect(output.entries()[0]).toMatchObject({
    message: 'to [REDACTED]',
    password: '[REDACTED]',
    body: '[REDACTED]',
    service: 'test',
    level: 'INFO',
  });
});
