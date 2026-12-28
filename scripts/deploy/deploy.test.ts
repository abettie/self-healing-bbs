import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { deploy } from './deploy.ts';
import { describeError } from './errors.ts';
import { createFake, createRepository, historyKey, writeFiles } from './fake-aws.ts';
import { zipDirectory } from './lambda.ts';

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const push = (commit = SHA1) => ({ commit, eventName: 'push' });

let root: string;
beforeEach(() => {
  root = createRepository();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const changeCode = (content = 'export const handler = 2;') =>
  writeFiles(root, { 'apps/bbs-api/dist/index.mjs': content });

const operations = (calls: { operation: string }[]) => calls.map((call) => call.operation);

describe('deploy', () => {
  test('初回は version を発行し、alias を切り替えて履歴を書く', async () => {
    const fake = createFake(root);
    await deploy(fake.context, push());

    expect(fake.functions.get('fn-bbs-api')!.live).toBe('1');
    expect(fake.history()).toEqual({
      operation: 'deploy',
      version: '1',
      previousVersion: null,
      commit: SHA1,
      at: '2026-12-28T00:00:00.000Z',
    });
    expect(
      operations(fake.calls).filter((o) => /Function|Publish|Alias|PutParameter/.test(o)),
    ).toEqual([
      'GetFunctionConfiguration',
      'GetFunctionConfiguration',
      'UpdateFunctionCode',
      'GetFunctionConfiguration',
      'PublishVersion',
      'GetFunctionConfiguration',
      'GetAlias',
      'UpdateAlias',
      'PutParameter',
    ]);
    const update = fake.calls.find((call) => call.operation === 'UpdateAlias')!;
    expect(update.input).toEqual({
      FunctionName: 'fn-bbs-api',
      Name: 'live',
      FunctionVersion: '1',
      RoutingConfig: { AdditionalVersionWeights: {} },
    });
    expect(fake.logs).toContain('::add-mask::web-secret');
    expect(fake.logs).toContain('::add-mask::artifact-secret');
    expect(fake.logs.filter((l) => !l.startsWith('::add-mask::')).join()).not.toContain('secret');
    expect(fake.summaries.join()).toContain('| bbs-api | 1 | - | 1111111 |');

    const sources = fake.calls.filter((call) => call.input.Bucket === 'artifact-secret');
    expect(sources.map((call) => call.input.Key).sort()).toEqual([
      `source/${SHA1}/apps/bbs-api/src/index.ts`,
      `source/${SHA1}/infra/main.tf`,
    ]);
  });

  test('画面は assets、その他、config.json、index.html の順に置いて invalidation する', async () => {
    const fake = createFake(root);
    await deploy(fake.context, push());

    const web = fake.calls.filter((call) => call.input.Bucket === 'web-secret');
    const immutable = 'public, max-age=31536000, immutable';
    expect(web.map(({ input }) => [input.Key, input.CacheControl, input.ContentType])).toEqual([
      ['assets/index-a.css', immutable, 'text/css; charset=utf-8'],
      ['assets/index-a.js', immutable, 'text/javascript; charset=utf-8'],
      ['favicon.svg', 'no-cache', 'image/svg+xml'],
      ['config.json', 'no-cache', 'application/json'],
      ['index.html', 'no-cache', 'text/html; charset=utf-8'],
    ]);
    expect(JSON.parse(web[3]!.input.Body as string)).toEqual({
      userPoolId: 'pool_secret',
      userPoolClientId: 'client-secret',
    });
    expect(fake.calls.at(-1)!.input).toMatchObject({
      DistributionId: 'DIST-SECRET',
      InvalidationBatch: {
        Paths: { Quantity: 3, Items: ['/favicon.svg', '/config.json', '/index.html'] },
      },
    });
  });

  test('2 回目は直前の version を記録する', async () => {
    const fake = createFake(root);
    await deploy(fake.context, push());
    changeCode();
    await deploy(fake.context, push(SHA2));

    expect(fake.history()).toMatchObject({ version: '2', previousVersion: '1', commit: SHA2 });
  });

  test('変更がなければ、コードも alias も履歴も変えない', async () => {
    const fake = createFake(root);
    await deploy(fake.context, push());
    fake.calls.length = 0;
    await deploy(fake.context, push(SHA2));

    for (const operation of ['UpdateFunctionCode', 'UpdateAlias', 'PutParameter']) {
      expect(operations(fake.calls)).not.toContain(operation);
    }
    expect(fake.history()).toMatchObject({ commit: SHA1 });
  });

  test('重み付けの routing があれば alias を更新する', async () => {
    const fake = createFake(root);
    await deploy(fake.context, push());
    fake.functions.get('fn-bbs-api')!.weights = { '2': 0.1 };
    fake.calls.length = 0;
    await deploy(fake.context, push());

    expect(operations(fake.calls)).toContain('UpdateAlias');
  });

  test('切り替え後に履歴の書き込みが失敗しても、再実行で直前の version を記録する', async () => {
    const fake = createFake(root);
    await deploy(fake.context, push());
    changeCode();
    fake.state.fail = (call) => call.operation === 'PutParameter';
    await expect(deploy(fake.context, push(SHA2))).rejects.toThrow('履歴の書き込み');
    expect(fake.functions.get('fn-bbs-api')!.live).toBe('2');

    fake.state.fail = undefined;
    await deploy(fake.context, push(SHA2));
    expect(fake.history()).toMatchObject({ version: '2', previousVersion: '1' });
  });

  test('rollback 後の自動デプロイは何も変えず、手動なら進む', async () => {
    const fake = createFake(root);
    fake.parameters.set(
      historyKey('bbs-api'),
      JSON.stringify({ operation: 'rollback', version: '1', previousVersion: '2' }),
    );
    await deploy(fake.context, push());

    expect(fake.changes()).toEqual([]);
    expect(fake.logs.find((line) => line.startsWith('::warning::'))).toContain('bbs-api');
    expect(fake.summaries.join()).toContain('bbs-api');

    await deploy(fake.context, { commit: SHA1, eventName: 'workflow_dispatch' });
    expect(fake.history()).toMatchObject({ operation: 'deploy', version: '1' });
  });

  test('2 つ目の関数の発行が失敗したら、alias は 1 つも変えない', async () => {
    writeFiles(root, { 'apps/ops-api/dist/index.mjs': 'export {};' });
    const fake = createFake(root, ['bbs-api', 'ops-api']);
    fake.state.fail = (call) =>
      call.operation === 'PublishVersion' && call.input.FunctionName === 'fn-ops-api';

    await expect(deploy(fake.context, push())).rejects.toThrow('ops-api');
    expect(operations(fake.calls)).not.toContain('UpdateAlias');
    expect(operations(fake.calls)).not.toContain('PutParameter');
  });

  test.each(['apps/bbs-api/dist/index.mjs', 'apps/bbs-web/dist/index.html'])(
    '%s がなければ何も変えない',
    async (path) => {
      rmSync(join(root, path));
      const fake = createFake(root);
      await expect(deploy(fake.context, push())).rejects.toThrow(path);
      expect(fake.changes()).toEqual([]);
    },
  );

  test('ContentType が分からない file があれば何も変えない', async () => {
    writeFiles(root, { 'apps/bbs-web/dist/a.bin': '' });
    const fake = createFake(root);
    await expect(deploy(fake.context, push())).rejects.toThrow('a.bin');
    expect(fake.changes()).toEqual([]);
  });

  test('target にない app は無視する', async () => {
    writeFiles(root, { 'apps/other/dist/index.mjs': '' });
    const fake = createFake(root);
    await deploy(fake.context, push());
    expect(fake.logs).toContain('other はデプロイの対象外です');
  });

  test('target が複数ページでもすべて読む', async () => {
    const fake = createFake(root);
    fake.state.pageSize = 1;
    await deploy(fake.context, push());
    expect(operations(fake.calls).filter((o) => o === 'GetParametersByPath')).toHaveLength(3);
    expect(fake.history()).toMatchObject({ version: '1' });
  });

  test.each([
    ['source がない', 'source', undefined],
    ['未知の名前', 'other/x', '{}'],
    ['JSON が不正', 'source', 'web-secret{'],
  ])('target の%sなら失敗し、値を出さない', async (_, name, value) => {
    const fake = createFake(root);
    const key = `/self-healing-bbs/deploy/target/${name}`;
    if (value === undefined) fake.parameters.delete(key);
    else fake.parameters.set(key, value);

    const error = await deploy(fake.context, push()).catch((e: unknown) => e);
    expect(describeError(error)).toContain(name.split('/')[0]);
    expect(describeError(error)).not.toContain('secret');
    expect(fake.changes()).toEqual([]);
  });

  test('AWS のエラーは、処理の名前と error.name と status だけを出す', async () => {
    const fake = createFake(root);
    fake.state.fail = (call) => call.operation === 'PutObject';
    const error = await deploy(fake.context, push()).catch((e: unknown) => e);
    expect(describeError(error)).toBe(
      'source の複製に失敗しました（AccessDeniedException, HTTP 403）',
    );
  });
});

test('同じ中身の zip は、時刻が違っても同じ bytes になる', () => {
  const directory = join(root, 'apps/bbs-api/dist');
  const first = zipDirectory(directory);
  changeCode('export const handler = 1;');
  expect(zipDirectory(directory)).toEqual(first);
});
