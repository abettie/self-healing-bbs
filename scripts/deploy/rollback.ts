import type { Context } from './context.ts';
import { DeployError } from './errors.ts';
import {
  commitForVersion,
  isVersion,
  previousVersionFor,
  readHistory,
  writeHistory,
  type History,
} from './history.ts';
import { assertVersionExists, getLive, switchLive } from './lambda.ts';
import { readTargets } from './targets.ts';

export interface RollbackInput {
  app: string;
  // 空なら直前の version
  version: string;
}

// rollback を続けると不具合のある version に戻るので、deploy の直後だけ自動で選ぶ
const previousOf = (history: History | null, live: string) => {
  const refuse = (reason: string) => new DeployError(`version を指定してください（${reason}）`);
  if (!history) throw refuse('デプロイの履歴がありません');
  if (history.operation !== 'deploy') throw refuse('直前の操作が rollback です');
  if (!history.previousVersion) throw refuse('直前の version の記録がありません');
  if (live !== history.version && live !== history.previousVersion) {
    throw refuse('live の向き先が履歴と一致しません');
  }
  return history.previousVersion;
};

export const rollback = async (context: Context, { app, version }: RollbackInput) => {
  if (version !== '' && !isVersion(version)) {
    throw new DeployError('VERSION は 1 以上の整数か空にしてください');
  }
  const target = (await readTargets(context)).lambdas.find((lambda) => lambda.app === app);
  if (!target) throw new DeployError('APP がデプロイ対象の関数にありません');

  const history = await readHistory(context, app);
  const live = await getLive(context, target);
  const next = version || previousOf(history, live.version);

  await assertVersionExists(context, target, next);
  if (live.version !== next || live.weighted) await switchLive(context, target, next);
  // 手作業で戻した後の記録にも使えるように、向き先が同じでも書く
  await writeHistory(context, app, {
    operation: 'rollback',
    version: next,
    previousVersion: previousVersionFor(next, live.version, history),
    commit: await commitForVersion(context, app, next),
    at: context.now().toISOString(),
  });

  const message = `${app} を version ${next} に戻しました（切り替え前: ${live.version}）`;
  context.log(message);
  context.summary(`${message}\n`);
};
