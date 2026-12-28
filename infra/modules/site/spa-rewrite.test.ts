import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

type Handler = (event: { request: { uri: string } }) => { uri: string };

// CloudFront Function は module ではないため、評価して handler を取り出す
const code = readFileSync(new URL('./spa-rewrite.js', import.meta.url), 'utf8');
const handler = runInNewContext(`${code}\nhandler;`) as Handler;

describe('spa-rewrite', () => {
  it.each([
    ['/', '/index.html'],
    ['/threads/abc', '/index.html'],
    ['/v1.2/page', '/index.html'],
    ['/assets/index-abc.js', '/assets/index-abc.js'],
    ['/config.json', '/config.json'],
  ])('%s は %s になる', (uri, expected) => {
    expect(handler({ request: { uri } }).uri).toBe(expected);
  });
});
