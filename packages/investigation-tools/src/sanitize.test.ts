import { expect, test } from 'vitest';
import { clip, sanitize } from './sanitize';

test.each([
  ['arn:aws:iam::123456789012:root', 'arn:aws:iam::[ACCOUNT]:root'],
  ['account 123456789012.', 'account [ACCOUNT].'],
  ['0190a000-0000-7000-8000-123456789012', '0190a000-0000-7000-8000-123456789012'],
  ['at 1798804800000', 'at 1798804800000'],
  ['from 10.0.0.1.', 'from [IP].'],
  ['203.0.113.255:443', '[IP]:443'],
  ['version 1.2.3', 'version 1.2.3'],
])('%s', (input, expected) => {
  expect(sanitize(input)).toBe(expected);
});

test('key も対象にする', () => {
  expect(sanitize({ '123456789012': ['10.0.0.1'] })).toEqual({ '[ACCOUNT]': ['[IP]'] });
});

test('長い文字列は code point の途中で切らない', () => {
  expect(clip('😀😀😀', 2)).toBe('😀😀…[+1文字]');
  expect(clip('😀😀', 2)).toBe('😀😀');
});
