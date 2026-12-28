import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { writeFiles } from './fake-aws.ts';

const SCRIPT = fileURLToPath(new URL('has-changes.sh', import.meta.url));

let root: string;
let base: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd: root,
    encoding: 'utf8',
  }).trim();

const commit = (files: Record<string, string>) => {
  writeFiles(root, files);
  git('add', '-A');
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'test');
  return git('rev-parse', 'HEAD');
};

const hasChanges = (from: string, to: string) =>
  execFileSync(SCRIPT, [from, to], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'has-changes-test-'));
  git('init', '-q');
  base = commit({ 'apps/a.ts': '1' });
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test.each([
  ['docs だけ', { 'docs/x.xlsx': '1' }, 'false'],
  ['.claude だけ', { '.claude/settings.json': '{}' }, 'false'],
  ['md だけ', { 'README.md': '1', 'apps/web/NOTE.md': '1' }, 'false'],
  ['コード', { 'apps/a.ts': '2' }, 'true'],
  ['混在', { 'docs/y.md': '1', 'infra/main.tf': '1' }, 'true'],
])('%sの変更は %s', (_, files: Record<string, string>, expected) => {
  const before = git('rev-parse', 'HEAD');
  expect(hasChanges(before, commit(files))).toBe(expected);
});

test.each(['', '0'.repeat(40), 'f'.repeat(40)])('BASE が "%s" なら true', (from) => {
  expect(hasChanges(from, base)).toBe('true');
});

test('HEAD が不正なら失敗する', () => {
  expect(() => hasChanges(base, 'f'.repeat(40))).toThrow();
});
