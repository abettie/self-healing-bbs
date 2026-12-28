import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { deploy } from './deploy.ts';
import { describeError } from './errors.ts';
import { createFake, createRepository, writeFiles } from './fake-aws.ts';
import { rollback } from './rollback.ts';

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);

let root: string;
beforeEach(() => {
  root = createRepository();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// version 1 と 2 をデプロイした状態
const deployed = async () => {
  const fake = createFake(root);
  await deploy(fake.context, { commit: SHA1, eventName: 'push' });
  writeFiles(root, { 'apps/bbs-api/dist/index.mjs': 'export const handler = 2;' });
  await deploy(fake.context, { commit: SHA2, eventName: 'push' });
  fake.calls.length = 0;
  return fake;
};

const run = (fake: ReturnType<typeof createFake>, version = '', app = 'bbs-api') =>
  rollback(fake.context, { app, version });

const live = (fake: ReturnType<typeof createFake>) => fake.functions.get('fn-bbs-api')!.live;

describe('rollback', () => {
  test('直前の version に戻し、戻し先の commit を記録する', async () => {
    const fake = await deployed();
    fake.state.pageSize = 1;
    await run(fake);

    expect(live(fake)).toBe('1');
    expect(fake.history()).toMatchObject({
      operation: 'rollback',
      version: '1',
      previousVersion: '2',
      commit: SHA1,
    });
    expect(fake.changes().map((call) => call.operation)).toEqual(['UpdateAlias', 'PutParameter']);
    expect(fake.changes()[1]!.input.Overwrite).toBe(true);
    expect(fake.summaries.at(-1)).toContain('version 1');
  });

  test('続けて version を指定せずに戻すことはできない', async () => {
    const fake = await deployed();
    await run(fake);
    fake.calls.length = 0;

    await expect(run(fake)).rejects.toThrow('version を指定してください');
    expect(fake.changes()).toEqual([]);
  });

  test('version を指定すれば戻せて、同じ向き先でも履歴を書く', async () => {
    const fake = await deployed();
    await run(fake, '1');
    fake.calls.length = 0;
    await run(fake, '1');

    expect(fake.changes().map((call) => call.operation)).toEqual(['PutParameter']);
    expect(fake.history()).toMatchObject({ version: '1', previousVersion: '2', commit: SHA1 });
  });

  test('記録の前に失敗した rollback は、再実行で同じ version になる', async () => {
    const fake = await deployed();
    fake.state.fail = (call) => call.operation === 'PutParameter';
    await expect(run(fake)).rejects.toThrow('履歴の書き込み');
    expect(live(fake)).toBe('1');

    fake.state.fail = undefined;
    await run(fake);
    expect(live(fake)).toBe('1');
    expect(fake.history()).toMatchObject({ operation: 'rollback', previousVersion: '2' });
  });

  test('live が履歴と合わなければ、version の指定を求める', async () => {
    const fake = await deployed();
    fake.functions.get('fn-bbs-api')!.live = '$LATEST';
    await expect(run(fake)).rejects.toThrow('一致しません');
    expect(fake.changes()).toEqual([]);
  });

  test.each([
    ['', 'unknown'],
    ['0', 'bbs-api'],
    ['1; x', 'bbs-api'],
    ['$LATEST', 'bbs-api'],
    ['9', 'bbs-api'],
  ])('version "%s"、app %s は何も変えずに失敗する', async (version, app) => {
    const fake = await deployed();
    const error = await run(fake, version, app).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(describeError(error)).not.toContain('arn:');
    expect(fake.changes()).toEqual([]);
  });
});
