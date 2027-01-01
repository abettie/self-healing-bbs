import {
  GetParameterHistoryCommand,
  GetParametersByPathCommand,
  type Parameter,
  type ParameterHistory,
} from '@aws-sdk/client-ssm';
import { z } from 'zod';
import { defineTool, type ToolContext } from './tool';
import { isRecord, parseJson } from './values';

// parameter の履歴は最大 100 件
const MAX_PAGES = 5;
const MAX_HISTORY = 10;
const HIDDEN = '[HIDDEN]';

/** 古い順の、すべての version。parameter が無ければ空。 */
export const parameterHistory = async (
  { clients, signal }: ToolContext,
  name: string,
): Promise<ParameterHistory[]> => {
  const history: ParameterHistory[] = [];
  let token: string | undefined;
  let pages = 0;
  try {
    do {
      const page = await clients.ssm.send(
        new GetParameterHistoryCommand({ Name: name, NextToken: token }),
        { abortSignal: signal },
      );
      history.push(...(page.Parameters ?? []));
      token = page.NextToken;
      pages += 1;
    } while (token && pages < MAX_PAGES);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ParameterNotFound')) throw error;
  }
  return history;
};

// SecureString は復号を求めないが、暗号文も渡さない
const versionOf = ({ Type, Value, Version, LastModifiedDate }: Parameter | ParameterHistory) => ({
  value: Type === 'String' ? Value : HIDDEN,
  version: Version,
  modified_at: LastModifiedDate?.toISOString(),
});

export const getAppConfig = defineTool({
  name: 'get_app_config',
  description:
    '掲示板のアプリ設定の現在の値と、変更の履歴（新しい順に最大 10 件）を返します。AppConfigError が出ているときや、投稿の長さの検証がおかしいときに使います。許される値の範囲は apps/bbs-api/src/settings.ts にあります。秘密の値と、変更した人は返しません。入力はありません。',
  schema: z.strictObject({}),
  run: async (_input, context) => {
    const { clients, targets, signal } = context;
    const current: Parameter[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await clients.ssm.send(
        new GetParametersByPathCommand({
          Path: targets.configPath,
          Recursive: false,
          NextToken: token,
        }),
        { abortSignal: signal },
      );
      current.push(...(page.Parameters ?? []));
      token = page.NextToken;
      pages += 1;
    } while (token && pages < MAX_PAGES);

    const histories = new Map(
      await Promise.all(
        targets.configNames.map(
          async (name) =>
            [name, await parameterHistory(context, `${targets.configPath}/${name}`)] as const,
        ),
      ),
    );
    const parameters = current.map((parameter) => {
      const name = parameter.Name!.slice(targets.configPath.length + 1);
      return {
        name,
        ...versionOf(parameter),
        history: (histories.get(name) ?? []).slice(-MAX_HISTORY).reverse().map(versionOf),
      };
    });
    const names = new Set(parameters.map(({ name }) => name));

    return {
      data: { missing: targets.configNames.filter((name) => !names.has(name)) },
      items: { key: 'parameters', values: parameters },
      truncated: token !== undefined,
    };
  },
});

const COMMIT = /^[0-9a-f]{40}$/;
const version = z.string().regex(/^[1-9][0-9]*$/);
const historySchema = z.object({
  operation: z.enum(['deploy', 'rollback']),
  version,
  previousVersion: version.nullable(),
  commit: z.string().regex(COMMIT).nullable(),
  at: z.iso.datetime(),
});

/** デプロイの履歴を古い順に返す。 */
export const deployHistory = async (context: ToolContext, app: 'bbs-api' | 'probe') => {
  const history = await parameterHistory(context, `${context.targets.historyPath}/${app}`);
  return history.flatMap(({ Value = '', Version }) => {
    const value = parseJson(Value);
    // 初期値の "{}" は履歴なし
    if (isRecord(value) && Object.keys(value).length === 0) return [];
    const parsed = historySchema.safeParse(value);
    return [parsed.success ? parsed.data : { invalid: true as const, version: Version }];
  });
};

export const getDeployHistory = defineTool({
  name: 'get_deploy_history',
  description:
    'bbs-api か probe のデプロイと rollback の履歴を、新しい順に最大 10 件返します。不具合が始まった時刻の直前にデプロイがあったか、戻し先の version とコードの commit を調べるときに使います。画面のデプロイと、terraform apply による変更は含みません。commit は list_source_files などに渡せます。',
  schema: z.strictObject({ app: z.enum(['bbs-api', 'probe']).describe('関数') }),
  run: async ({ app }, context) => {
    const history = await deployHistory(context, app);
    return {
      data: {},
      items: { key: 'history', values: history.slice(-MAX_HISTORY).reverse() },
      truncated: history.length > MAX_HISTORY,
      omittedItems: Math.max(0, history.length - MAX_HISTORY),
    };
  },
});
