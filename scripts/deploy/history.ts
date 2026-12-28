import {
  GetParameterCommand,
  GetParameterHistoryCommand,
  PutParameterCommand,
} from '@aws-sdk/client-ssm';
import type { Context } from './context.ts';
import { DeployError, step } from './errors.ts';

export interface History {
  operation: 'deploy' | 'rollback';
  version: string;
  previousVersion: string | null;
  commit: string | null;
  at: string;
}

export const historyName = (app: string) => `/self-healing-bbs/deploy/history/${app}`;

export const isVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]*$/.test(value);

// 初期値の "{}" は履歴なし
const parseHistory = (value: string): History | null => {
  let history: Partial<History>;
  try {
    history = JSON.parse(value) as Partial<History>;
    if (Object.keys(history).length === 0) return null;
  } catch {
    throw new DeployError('デプロイの履歴が JSON ではありません');
  }
  if (
    (history.operation !== 'deploy' && history.operation !== 'rollback') ||
    !isVersion(history.version)
  ) {
    throw new DeployError('デプロイの履歴の形が不正です');
  }
  return history as History;
};

export const readHistory = ({ ssm }: Context, app: string) =>
  step(`${app} の履歴の読み込み`, async () => {
    const { Parameter } = await ssm.send(new GetParameterCommand({ Name: historyName(app) }));
    return parseHistory(Parameter!.Value!);
  });

export const writeHistory = ({ ssm }: Context, app: string, history: History) =>
  step(`${app} の履歴の書き込み`, () =>
    ssm.send(
      new PutParameterCommand({
        Name: historyName(app),
        Value: JSON.stringify(history),
        Overwrite: true,
      }),
    ),
  );

// 切り替えの後に記録だけ失敗すると live と新しい version が同じになるので、履歴から補う
export const previousVersionFor = (
  version: string,
  live: string,
  history: History | null,
): string | null => {
  if (!isVersion(live)) return null;
  if (live !== version) return live;
  if (!history) return null;
  return history.version !== version ? history.version : (history.previousVersion ?? null);
};

export const commitForVersion = ({ ssm }: Context, app: string, version: string) =>
  step(`${app} の過去の履歴の読み込み`, async () => {
    let commit: string | null = null;
    let token: string | undefined;
    do {
      const page = await ssm.send(
        new GetParameterHistoryCommand({ Name: historyName(app), NextToken: token }),
      );
      // 古い順に返るので、最後に見つけたものが最も新しい
      for (const { Value } of page.Parameters ?? []) {
        const history = parseHistory(Value!);
        if (history?.version === version && history.commit) commit = history.commit;
      }
      token = page.NextToken;
    } while (token);
    return commit;
  });
