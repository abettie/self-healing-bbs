import { expect, test } from 'vitest';
import { redact } from './redact';

const jwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl';

test('秘密の key は、値の型にかかわらず置き換える', () => {
  const keys = [
    'password',
    'client_secret',
    'accessToken',
    'refresh-token',
    'Authorization',
    'cookie',
    'cookies',
    'x-api-key',
    'credentials',
    'userEmail',
    'email_address',
  ];
  const input = Object.fromEntries(keys.map((key) => [key, { value: 1 }]));

  expect(redact(input)).toEqual(Object.fromEntries(keys.map((key) => [key, '[REDACTED]'])));
  expect(redact({ token: null })).toEqual({ token: null });
});

test('秘密でない項目は残す', () => {
  const input = { inputTokens: 1, maxTokens: 2, tokenUse: 'access', titleLength: 3 };

  expect(redact(input)).toEqual(input);
});

test('title と body は、文字列と配列だけを置き換える', () => {
  expect(redact({ title: 'a', body: ['b'] })).toEqual({
    title: '[REDACTED]',
    body: '[REDACTED]',
  });
  expect(redact({ body: { type: 'string', length: 1 } })).toEqual({
    body: { type: 'string', length: 1 },
  });
});

test.each([
  'user.name+tag@example.co.jp',
  jwt,
  'Bearer abc.def-123',
  'sk-ant-api03-dummy_value',
  'xoxb-0000-dummy',
  'AKIAIOSFODNN7EXAMPLE',
  'ASIAIOSFODNN7EXAMPLE',
])('文字列の中の %s を置き換える', (secret) => {
  expect(redact({ list: [`before ${secret} after`] })).toEqual({
    list: ['before [REDACTED] after'],
  });
});

test('長い文字列でも時間がかからない', () => {
  const started = performance.now();
  redact(['a'.repeat(200_000), 'eyJ'.repeat(50_000), `a@${'b.'.repeat(50_000)}1`]);

  expect(performance.now() - started).toBeLessThan(1000);
});

test('循環参照で落ちない', () => {
  const input: Record<string, unknown> = { name: 'a' };
  input.self = input;

  expect(redact(input)).toEqual({ name: 'a', self: '[Circular]' });
});
