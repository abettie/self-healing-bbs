import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './context.ts';
import { DeployError } from './errors.ts';
import { previousVersionFor, readHistory, writeHistory, type History } from './history.ts';
import { getLive, publishVersion, switchLive, zipDirectory } from './lambda.ts';
import { copySource } from './source.ts';
import { readTargets, type LambdaTarget, type Targets } from './targets.ts';
import { deployWeb, listWebFiles } from './web.ts';

export interface DeployInput {
  commit: string;
  eventName: string;
}

const distDirectory = ({ root }: Context, app: string) => join(root, 'apps', app, 'dist');

// AWS を変える前に、build の結果がそろっていることを確かめる
const checkDist = (context: Context, { lambdas, webs }: Targets) => {
  const required = [
    ...lambdas.map(({ app }) => ({ app, file: 'index.mjs' })),
    ...webs.map(({ app }) => ({ app, file: 'index.html' })),
  ];
  for (const { app, file } of required) {
    if (!existsSync(join(distDirectory(context, app), file))) {
      throw new DeployError(`apps/${app}/dist/${file} がありません`);
    }
  }
  for (const { app } of webs) listWebFiles(distDirectory(context, app));

  const targets = new Set(required.map(({ app }) => app));
  for (const app of readdirSync(join(context.root, 'apps'))) {
    if (!targets.has(app) && existsSync(distDirectory(context, app))) {
      context.log(`${app} はデプロイの対象外です`);
    }
  }
};

export const deploy = async (context: Context, { commit, eventName }: DeployInput) => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new DeployError('GITHUB_SHA が不正です');
  const targets = await readTargets(context);
  checkDist(context, targets);

  const lambdas: { target: LambdaTarget; history: History | null }[] = [];
  for (const target of targets.lambdas) {
    lambdas.push({ target, history: await readHistory(context, target.app) });
  }

  const rolledBack = lambdas
    .filter(({ history }) => history?.operation === 'rollback')
    .map(({ target }) => target.app);
  if (rolledBack.length > 0 && eventName !== 'workflow_dispatch') {
    const message = `rollback 後のため自動デプロイを止めています（対象: ${rolledBack.join(', ')}）。修正を master に入れた後、CI workflow を手動で実行してください`;
    context.log(`::warning::${message}`);
    context.summary(`${message}\n`);
    return;
  }

  await copySource(context, targets.sourceBucket, commit);

  // すべての関数の version ができてから alias を切り替え、一部だけが新しくなるのを避ける
  const published: ((typeof lambdas)[number] & { version: string })[] = [];
  for (const lambda of lambdas) {
    const zip = zipDirectory(distDirectory(context, lambda.target.app));
    published.push({ ...lambda, version: await publishVersion(context, lambda.target, zip) });
  }

  const rows: string[] = [];
  for (const { target, history, version } of published) {
    const live = await getLive(context, target);
    const switching = live.version !== version || live.weighted;
    if (switching) await switchLive(context, target, version);

    let recorded = history;
    if (switching || history?.version !== version || history.operation === 'rollback') {
      recorded = {
        operation: 'deploy',
        version,
        previousVersion: previousVersionFor(version, live.version, history),
        commit,
        at: context.now().toISOString(),
      };
      await writeHistory(context, target.app, recorded);
    }
    context.log(`${target.app}: version ${version}`);
    rows.push(
      `| ${target.app} | ${version} | ${recorded?.previousVersion ?? '-'} | ${commit.slice(0, 7)} |`,
    );
  }

  for (const web of targets.webs) {
    await deployWeb(context, web, commit);
    context.log(`${web.app}: 配置しました`);
  }

  context.summary(
    ['| 関数 | version | 直前の version | commit |', '|---|---|---|---|', ...rows, ''].join('\n'),
  );
};
