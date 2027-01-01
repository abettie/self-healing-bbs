import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { deployHistory } from './parameters';
import { defineTool, ToolError, type ToolContext } from './tool';

const MAX_PAGES = 10;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_LINES = 200;

const AREAS = {
  bbs_api: ['apps/bbs-api/', 'packages/shared/'],
  probe: ['apps/probe/', 'packages/shared/'],
  infra: ['infra/'],
};
const ROOTS = [...new Set(Object.values(AREAS).flat())];

const isReadable = (path: string) =>
  ROOTS.some((root) => path.startsWith(root)) &&
  !path.endsWith('.test.ts') &&
  path !== 'packages/shared/src/test-support.ts';

const commit = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .describe('デプロイ履歴にある commit（40 桁の 16 進数）');
const path = z.string().min(1).max(200);

const assertDeployed = async (context: ToolContext, commits: string[]) => {
  const histories = await Promise.all(
    (['bbs-api', 'probe'] as const).map((app) => deployHistory(context, app)),
  );
  const known = new Set(histories.flat().map((entry) => ('commit' in entry ? entry.commit : null)));
  if (!commits.every((value) => known.has(value))) {
    throw new ToolError('unknown_commit', 'デプロイ履歴にない commit です');
  }
};

const unknownPath = () =>
  new ToolError('unknown_path', 'その commit のファイルの一覧にない path です');

const readObject = async (
  { clients, targets, signal }: ToolContext,
  revision: string,
  file: string,
) => {
  const tooLarge = () => new ToolError('too_large', 'ファイルが大きすぎます');
  const { Body, ContentLength } = await clients.s3.send(
    new GetObjectCommand({
      Bucket: targets.artifactBucket,
      Key: `source/${revision}/${file}`,
    }),
    { abortSignal: signal },
  );
  if ((ContentLength ?? 0) > MAX_FILE_BYTES) throw tooLarge();
  const text = await Body!.transformToString();
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw tooLarge();
  return text;
};

const diffLines = (file: string, before: string, after: string) =>
  structuredPatch(file, file, before, after, '', '', { context: 3 }).hunks.flatMap((hunk) => [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines,
  ]);

export const createSourceTools = () => {
  const lists = new Map<string, Map<string, string | undefined>>();

  /** commit の複製にある path と ETag。 */
  const listFiles = async (context: ToolContext, revision: string) => {
    const cached = lists.get(revision);
    if (cached) return cached;

    const prefix = `source/${revision}/`;
    const files: [string, string | undefined][] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await context.clients.s3.send(
        new ListObjectsV2Command({
          Bucket: context.targets.artifactBucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
        { abortSignal: context.signal },
      );
      for (const { Key, ETag } of page.Contents ?? []) {
        const file = Key!.slice(prefix.length);
        if (isReadable(file)) files.push([file, ETag]);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
      pages += 1;
    } while (token && pages < MAX_PAGES);

    if (files.length === 0) {
      throw new ToolError('source_not_found', 'その commit のコードの複製がありません');
    }
    const result = new Map(files);
    lists.set(revision, result);
    return result;
  };

  const listSourceFiles = defineTool({
    name: 'list_source_files',
    description:
      'デプロイした commit のコードのファイルの一覧を返します。read_source_file に渡す path を調べるときに使います。テストと、画面などの対象外のコードは返しません。infra はその commit の時点のコードで、terraform apply 済みとは限りません。',
    schema: z.strictObject({
      commit,
      area: z
        .enum(['bbs_api', 'probe', 'infra'])
        .describe('bbs_api と probe は packages/shared を含む'),
    }),
    run: async (input, context) => {
      await assertDeployed(context, [input.commit]);
      const files = [...(await listFiles(context, input.commit)).keys()].filter((file) =>
        AREAS[input.area].some((root) => file.startsWith(root)),
      );
      return { data: {}, items: { key: 'files', values: files } };
    },
  });

  const readSourceFile = defineTool({
    name: 'read_source_file',
    description:
      'デプロイした commit のファイルを、行番号を付けて返します。例外の stack の位置や、設定の定義を確かめるときに使います。読めるのは list_source_files が返す path だけです。1 回に最大 200 行で、長い結果は後ろの行を省くので、start_line を指定して続きを読んでください。',
    schema: z.strictObject({
      commit,
      path: path.describe('list_source_files が返す path'),
      start_line: z.int().min(1).nullable().describe('始めの行（1 以上）。null は 1'),
      line_count: z.int().min(1).max(MAX_LINES).nullable().describe('行数（1〜200）。null は 200'),
    }),
    // コードは途中で切らない
    maxStringLength: Infinity,
    run: async (input, context) => {
      await assertDeployed(context, [input.commit]);
      if (!(await listFiles(context, input.commit)).has(input.path)) throw unknownPath();
      const lines = (await readObject(context, input.commit, input.path)).split('\n');
      if (lines.at(-1) === '') lines.pop();
      const start = input.start_line ?? 1;
      return {
        data: { path: input.path, total_lines: lines.length, start_line: start },
        items: {
          key: 'lines',
          values: lines
            .slice(start - 1, start - 1 + (input.line_count ?? MAX_LINES))
            .map((line, index) => `${start + index}: ${line}`),
        },
      };
    },
  });

  const compareSource = defineTool({
    name: 'compare_source',
    description:
      'デプロイした 2 つの commit のコードを比べます。path が null なら変わったファイルの一覧を、指定すればそのファイルの差分を返します。不具合がどのデプロイの変更で入ったかを調べるときに使います。テストと対象外のコードは比べません。',
    schema: z.strictObject({
      from_commit: commit,
      to_commit: commit,
      path: path.nullable().describe('差分を見る path。null は変わったファイルの一覧'),
    }),
    maxStringLength: Infinity,
    run: async (input, context) => {
      await assertDeployed(context, [input.from_commit, input.to_commit]);
      const [from, to] = await Promise.all([
        listFiles(context, input.from_commit),
        listFiles(context, input.to_commit),
      ]);

      if (input.path === null) {
        const changed = [...new Set([...from.keys(), ...to.keys()])].sort().flatMap((file) => {
          if (!from.has(file)) return [{ path: file, change: 'added' }];
          if (!to.has(file)) return [{ path: file, change: 'removed' }];
          return from.get(file) === to.get(file) ? [] : [{ path: file, change: 'modified' }];
        });
        return { data: {}, items: { key: 'changed_files', values: changed } };
      }

      const file = input.path;
      if (!from.has(file) && !to.has(file)) throw unknownPath();
      const [before, after] = await Promise.all([
        from.has(file) ? readObject(context, input.from_commit, file) : '',
        to.has(file) ? readObject(context, input.to_commit, file) : '',
      ]);
      return {
        data: { path: file },
        items: { key: 'diff', values: diffLines(file, before, after) },
      };
    },
  });

  return [listSourceFiles, readSourceFile, compareSource];
};
