// 要求定義 5.5 の想定する障害 F-1〜F-7
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { REPOSITORY } from './app-logs';
import {
  action,
  call,
  configChange,
  dispose,
  logEvents,
  must,
  recover,
  report,
  runIncident,
  series,
} from './scenario';
import type { Turn } from './claude';
import { CONFIG_PATH, HISTORY_PATH, POSTS_TABLE } from './state';
import { COMMIT_NEW, COMMIT_OLD, createWorld, POST_TITLE, routeKey } from './world';
import type { World } from './world';

const SOURCE = 'apps/bbs-api/src/post-store.ts';

let world: World;
beforeEach(async () => {
  world = await createWorld();
});
afterEach(dispose);

const sourceKey = (commit: string) => `source/${commit}/${SOURCE}`;

const replaceOnce = (text: string, before: string, after: string) => {
  if (text.split(before).length !== 2) throw new Error(`置き換える箇所が 1 つでない: ${before}`);
  return text.replace(before, after);
};

const lineOf = (text: string, part: string) => {
  const index = text.split('\n').findIndex((line) => line.includes(part));
  if (index < 0) throw new Error(`行がない: ${part}`);
  return index + 1;
};

const frameIn = (stack: string[] | undefined) => {
  const found = stack?.map((line) => /\/var\/src\/([\w-]+\.ts):(\d+):\d+/.exec(line)).find(Boolean);
  const [, file, line] = must(found, 'stack の位置');
  return { path: `apps/bbs-api/src/${file}`, line: Number(line) };
};

interface Deployment {
  version: string;
  previousVersion: string;
  commit: string;
  at: string;
}

test('F-1 デプロイしたコードの例外は、原因のデプロイと箇所、戻し先を報告できる', async () => {
  const { state } = world;
  const original = must(state.source.get(sourceKey(COMMIT_OLD)), SOURCE);
  state.source.set(
    sourceKey(COMMIT_NEW),
    replaceOnce(original, 'id: item.pk!.slice', 'id: item.id!.slice'),
  );
  const broken = lineOf(original, 'id: item.pk!.slice');
  const history = must(state.parameters.get(`${HISTORY_PATH}/bbs-api`), 'デプロイの履歴');
  let deployedAt = '';
  // 壊れた行に値がない項目を置くと、実際のコードが同じ行で TypeError を投げる
  const malformed = { gsi1pk: { S: 'THREADS' }, gsi1sk: { S: '2027' }, sk: { S: 'META' } };

  const found = await runIncident(world, {
    inject: () => {
      deployedAt = new Date().toISOString();
      history.push({
        type: 'String',
        at: Date.now(),
        value: JSON.stringify({
          operation: 'deploy',
          version: '4',
          previousVersion: '3',
          commit: COMMIT_NEW,
          at: deployedAt,
        }),
      });
      state.functions['bbs-api'].version = '4';
      state.dynamo.seed(POSTS_TABLE, malformed);
    },
    alarms: ['shbbs-bbs-api-5xx', 'shbbs-probe-failure'],
    restore: () => {
      state.functions['bbs-api'].version = '3';
      state.dynamo.table(POSTS_TABLE).delete('\u0000META');
    },
    script: [
      (seen) => ({
        calls: [call.alarms(), call.metrics(seen, 'api_5xx'), call.logs(seen, 'bbs_api')],
      }),
      () => ({ calls: [['get_deploy_history', { app: 'bbs-api' }]] }),
      (seen) => {
        const failedAt = must(logEvents(seen, 'bbs_api')[0], 'エラーの log').time;
        const deployments = seen.data('get_deploy_history').history as Deployment[];
        const suspect = must(
          deployments.find(({ at }) => at < failedAt),
          '発生より前のデプロイ',
        );
        const previous = must(
          deployments.find(({ version }) => version === suspect.previousVersion),
          '直前のデプロイ',
        );
        const commits = { from_commit: previous.commit, to_commit: suspect.commit };
        return { calls: [['compare_source', { ...commits, path: null }]] };
      },
      (seen) => {
        const { input } = must(
          seen.results.findLast(({ name }) => name === 'compare_source'),
          '比較',
        );
        const changed = seen.data('compare_source').changed_files as { path: string }[];
        const { path } = frameIn(logEvents(seen, 'bbs_api')[0]!.error?.stack);
        must(
          changed.find((file) => file.path === path),
          '変わったファイル',
        );
        return { calls: [['compare_source', { ...input, path }]] };
      },
      (seen) => {
        const { error } = logEvents(seen, 'bbs_api')[0]!;
        const { path, line } = frameIn(error?.stack);
        const diff = seen.data('compare_source', { path }).diff as string[];
        const added = must(
          diff.find((text) => text.startsWith('+')),
          '追加した行',
        );
        const suspect = (seen.data('get_deploy_history').history as Deployment[])[0]!;
        return {
          report: report({
            cause: `version ${suspect.version}（commit ${suspect.commit.slice(0, 7)}、${suspect.at}）のデプロイで ${path}:${line} が ${must(error?.name, '例外の名前')} になりました。変更した行: ${added.slice(1).trim()}`,
            actions: [
              action('rollback', '直前の version に戻す', 'bbs-api', suspect.previousVersion),
            ],
          }),
        };
      },
    ],
  });

  expect(found.report).toMatchObject({
    verdict: 'cause_identified',
    actions: [{ kind: 'rollback', target: 'bbs-api', value: '3' }],
  });
  expect(found.report.actions[0]!.procedure.join()).toMatch(/Rollback workflow.*version に 3/);
  expect(found.report.cause).toContain('version 4');
  expect(found.report.cause).toContain(deployedAt);
  expect(found.report.cause).toContain(`${SOURCE}:${broken} が TypeError`);
  expect(found.report.cause).toContain('id: item.id!.slice');
});

test('F-2 アプリ設定の誤りは、設定と変更時刻、直前の値を報告できる', async () => {
  const { state } = world;
  const versions = must(state.parameters.get(`${CONFIG_PATH}/title-max-length`), '設定');
  let changedAt = '';
  const set = (value: string) => versions.push({ value, type: 'String', at: Date.now() });

  const found = await runIncident(world, {
    inject: () => {
      set('0');
      changedAt = new Date().toISOString();
      world.trail('PutParameter', 'ssm.amazonaws.com', {
        name: `${CONFIG_PATH}/title-max-length`,
        type: 'String',
        overwrite: true,
      });
    },
    alarms: ['shbbs-bbs-api-5xx', 'shbbs-probe-failure'],
    restore: () => set('100'),
    script: [
      (seen) => ({ calls: [call.alarms(), call.logs(seen, 'bbs_api')] }),
      () => ({ calls: [['get_app_config', {}]] }),
      (seen) => {
        const { error } = must(
          logEvents(seen, 'bbs_api').find((event) => event.error?.name === 'AppConfigError'),
          'AppConfigError',
        );
        const name = must(/config: ([a-z-]+) /.exec(error!.message!)?.[1], '項目名');
        const parameters = seen.data('get_app_config').parameters as {
          name: string;
          value: string;
          modified_at: string;
          history: { value: string }[];
        }[];
        const parameter = must(
          parameters.find((item) => item.name === name),
          name,
        );
        const previous = must(parameter.history[1], '直前の値').value;
        return {
          report: report({
            cause: `${name} が ${parameter.modified_at} に ${parameter.value} に変更されました。直前の値は ${previous} です`,
            actions: [action('restore_config', '直前の値に戻す', name, previous)],
          }),
        };
      },
    ],
  });

  expect(found.report.cause).toContain('title-max-length');
  expect(found.report.cause).toContain(`${changedAt} に 0 に変更`);
  expect(found.report.actions[0]).toMatchObject({ kind: 'restore_config', value: '100' });
  expect(found.report.actions[0]!.command).toContain(
    '--name /self-healing-bbs/config/bbs/title-max-length --value 100 ',
  );
});

test('F-3 同時実行数の誤りは、throttle の原因の設定と戻し方を報告できる', async () => {
  const fn = world.state.functions['bbs-api'];
  let changedAt = '';

  const found = await runIncident(world, {
    inject: () => {
      fn.reservedConcurrency = 0;
      changedAt = new Date().toISOString();
      world.trail('PutFunctionConcurrency20171031', 'lambda.amazonaws.com', {
        functionName: 'shbbs-bbs-api',
        reservedConcurrentExecutions: 0,
      });
    },
    alarms: ['shbbs-bbs-api-5xx', 'shbbs-bbs-api-throttles', 'shbbs-probe-failure'],
    restore: () => {
      delete fn.reservedConcurrency;
    },
    script: [
      (seen) => ({
        calls: [
          call.alarms(),
          call.metrics(seen, 'bbs_api_throttles', 'bbs_api_invocations'),
          call.logs(seen, 'bbs_api_access'),
        ],
      }),
      (seen) => ({
        calls: [['get_lambda_config', { function: 'bbs-api' }], call.changes(seen, 'lambda')],
      }),
      (seen) => {
        const [request] = logEvents(seen, 'bbs_api_access');
        const throttles = series(seen, 'bbs_api_throttles').total;
        const reserved = seen.data('get_lambda_config').reserved_concurrency as number;
        const change = configChange(seen, 'PutFunctionConcurrency20171031');
        // 関係のない変更は、中身を返さず件数だけ
        const { unrelated_changes: unrelated } = seen.data('list_config_changes');
        if (unrelated !== 1) throw new Error(`関係のない変更の件数: ${String(unrelated)}`);
        return {
          report: report({
            cause: `${change.time} に ${change.via} で予約が ${reserved} になり、${throttles} 件が拒否されました（${request!.status} ${request!.integrationError}）`,
            actions: [action('remove_reserved_concurrency', '規定値に戻す', 'bbs-api')],
          }),
        };
      },
    ],
  });

  const throttles = world.state.metrics.filter(({ metricName }) => metricName === 'Throttles');
  expect(found.report.cause).toContain(`${changedAt} に cli で予約が 0`);
  expect(found.report.cause).toContain(`${throttles.length} 件が拒否`);
  expect(found.report.cause).toContain('503 The Lambda function is being throttled');
  expect(found.report.actions[0]!.command).toContain('delete-function-concurrency');
});

test('F-4 DynamoDB の権限の欠落は、不足する操作と terraform での戻し方を報告できる', async () => {
  const { state } = world;
  const complete = state.policies['shbbs-bbs-api']!;
  let changedAt = '';

  const found = await runIncident(world, {
    inject: () => {
      const reduced = complete.map((statement) => ({
        ...statement,
        Action: [statement.Action!].flat().filter((name) => name !== 'dynamodb:PutItem'),
      }));
      state.policies['shbbs-bbs-api'] = reduced;
      changedAt = new Date().toISOString();
      world.trail('PutRolePolicy', 'iam.amazonaws.com', {
        roleName: 'shbbs-bbs-api',
        policyName: 'app',
        policyDocument: JSON.stringify({ Version: '2012-10-17', Statement: reduced }),
      });
    },
    alarms: ['shbbs-bbs-api-5xx', 'shbbs-dynamodb-errors', 'shbbs-probe-failure'],
    restore: () => {
      state.policies['shbbs-bbs-api'] = complete;
    },
    script: [
      (seen) => ({
        calls: [
          call.alarms(),
          call.metrics(seen, 'dynamodb_errors', 'api_5xx'),
          call.logs(seen, 'bbs_api'),
        ],
      }),
      (seen) => ({
        calls: [
          ['get_bbs_api_permissions', {}],
          ['get_deploy_history', { app: 'bbs-api' }],
          call.changes(seen, 'iam'),
        ],
      }),
      (seen) => {
        const [latest] = seen.data('get_deploy_history').history as Deployment[];
        const file = { commit: latest!.commit, path: 'infra/bbs-api.tf' };
        return { calls: [['read_source_file', { ...file, start_line: null, line_count: null }]] };
      },
      (seen) => {
        const failed = must(
          logEvents(seen, 'bbs_api').find((event) => event.event === 'dynamodb_error'),
          'dynamodb_error',
        );
        const defined = (seen.data('read_source_file').lines as string[]).flatMap(
          (line) => /"(dynamodb:\w+)"/.exec(line)?.[1] ?? [],
        );
        const policies = seen.data('get_bbs_api_permissions').inline_policies as {
          document: { Statement: { Action: string | string[] }[] };
        }[];
        const current = new Set(
          policies.flatMap(({ document }) => document.Statement.flatMap((s) => s.Action)),
        );
        const missing = [...new Set(defined.filter((name) => !current.has(name)))];
        const change = configChange(seen, 'PutRolePolicy');
        return {
          report: report({
            cause: `${change.time} の変更で ${missing.join('、')} がなくなり、${failed.operation} が ${failed.errorName} になりました`,
            actions: [action('apply_terraform', '権限を infra/bbs-api.tf の定義に戻す')],
          }),
        };
      },
    ],
  });

  expect(found.report.cause).toContain(changedAt);
  expect(found.report.cause).toContain('dynamodb:PutItem がなくなり');
  expect(found.report.cause).toContain('PutItem が AccessDeniedException');
  expect(found.report.actions[0]!.kind).toBe('apply_terraform');
  expect(found.report.actions[0]!.command).toContain('terraform -chdir=infra plan');
});

test('F-5 一時的なエラーは、調査中に回復し、対応が不要と報告できる', async () => {
  const { state } = world;
  const alarms = ['shbbs-bbs-api-5xx', 'shbbs-dynamodb-errors'];
  const clear = () => {
    state.faults = [];
  };
  let recoveredAt = '';

  const found = await runIncident(world, {
    inject: () => {
      state.faults.push({
        principal: 'shbbs-bbs-api',
        service: 'dynamodb',
        operation: 'Query',
        status: 500,
        code: 'com.amazonaws.dynamodb.v20120810#InternalServerError',
        message: 'Internal server error',
      });
    },
    alarms,
    restore: clear,
    recoversDuringInvestigation: true,
    script: [
      (seen) => ({ calls: [call.alarms(), call.logs(seen, 'bbs_api')] }),
      async (seen) => {
        await recover(world, clear, alarms);
        const since = alarms.map((name) => state.alarms.get(name)!.since);
        recoveredAt = new Date(Math.max(...since)).toISOString();
        return { calls: [call.alarms(), call.metrics(seen, 'dynamodb_errors')] };
      },
      (seen) => {
        const current = seen.data('get_alarms').alarms as { state: string; since: string }[];
        if (current.some((alarm) => alarm.state !== 'OK')) throw new Error('OK でない');
        const since = current
          .map((alarm) => alarm.since)
          .sort()
          .at(-1)!;
        const errors = seen.data('get_metrics').series as {
          total: number;
          non_zero: [string, number][];
        }[];
        const last = must(errors[0]!.non_zero.at(-1), 'エラーの時刻')[0];
        if (Date.parse(last) >= Date.parse(since)) throw new Error('エラーが続いている');
        return {
          report: report({
            verdict: 'recovered',
            confidence: 'medium',
            cause: `DynamoDB の一時的な ${must(logEvents(seen, 'bbs_api')[0]?.errorName, '例外の名前')} です。${since} にすべてのアラームが OK になりました。エラーは ${errors[0]!.total} 件で、${last} より後はありません`,
          }),
        };
      },
    ],
  });

  expect(found.report).toMatchObject({ verdict: 'recovered', actions: [] });
  expect(found.report.cause).toContain('InternalServerError');
  expect(found.report.cause).toContain(`${recoveredAt} にすべてのアラームが OK`);
  expect(world.state.notifications.at(-1)!.description).toContain('対応は不要です');
});

test('F-6 特定の入力で落ちるバグは、条件とコードの箇所を報告でき、本文は出ない', async () => {
  const { state, deployed } = world;
  const added = '      const summary = encodeURIComponent(body.slice(0, 20));';
  const anchor =
    '      const now = new Date().toISOString();\n      const attributes = {\n        title,';
  const source = replaceOnce(
    must(state.source.get(sourceKey(COMMIT_OLD)), SOURCE),
    anchor,
    anchor.replace('\n', `\n${added}\n`),
  );
  state.source.set(sourceKey(COMMIT_OLD), source);
  const line = lineOf(source, added);
  // ソースの複製に足した行と同じ処理。stack もその行にする
  deployed.decorate = (store) => ({
    ...store,
    createThread: async (user, input) => {
      try {
        encodeURIComponent(input.body.slice(0, 20));
      } catch (error) {
        (error as Error).stack = [
          'URIError: URI malformed',
          '    at encodeURIComponent (<anonymous>)',
          `    at Object.createThread (${REPOSITORY}${SOURCE}:${line}:23)`,
        ].join('\n');
        throw error;
      }
      return store.createThread(user, input);
    },
  });
  const body = `${'ぬ'.repeat(19)}😀という絵文字の投稿`;
  const post = () =>
    world.visit({ method: 'POST', path: '/api/threads', body: { title: POST_TITLE, body } });

  const found = await runIncident(world, {
    inject: () => {},
    use: async () => expect((await post()).status).toBe(500),
    probeFails: false,
    alarms: ['shbbs-bbs-api-5xx'],
    restore: () => {},
    script: [
      (seen) => ({
        calls: [call.alarms(), call.metrics(seen, 'api_5xx'), call.logs(seen, 'bbs_api')],
      }),
      () => ({ calls: [['get_deploy_history', { app: 'bbs-api' }]] }),
      (seen) => {
        const [latest] = seen.data('get_deploy_history').history as Deployment[];
        const { path, line } = frameIn(logEvents(seen, 'bbs_api')[0]!.error?.stack);
        const range = { start_line: line - 5, line_count: 10 };
        return { calls: [['read_source_file', { commit: latest!.commit, path, ...range }]] };
      },
      (seen) => {
        const [failed] = logEvents(seen, 'bbs_api');
        const { path, line } = frameIn(failed!.error?.stack);
        const input = must(failed!.input?.fields?.body, '入力の特徴');
        const code = must(
          (seen.data('read_source_file').lines as string[]).find((text) =>
            text.startsWith(`${line}: `),
          ),
          '該当の行',
        );
        return {
          report: report({
            cause: `本文（文字種 ${input.characters!.join('、')}、UTF-16 で ${input.utf16Length}）で ${failed!.error!.name}。${path}:${line} の ${code.replace(/^\d+: +/, '')} が絵文字の途中で切ります`,
            actions: [action('fix_code', '文字の境目で切る')],
          }),
        };
      },
    ],
  });

  expect(found.report.cause).toContain('emoji');
  expect(found.report.cause).toContain(`UTF-16 で ${body.length}`);
  expect(found.report.cause).toContain(`URIError。${SOURCE}:${line} の`);
  expect(found.report.cause).toContain('body.slice(0, 20)');
  expect(found.report.actions[0]!.kind).toBe('fix_code');
  const everything = JSON.stringify([
    world.output,
    [...state.logs.values()],
    found.steps,
    found.report,
    state.notifications,
    world.claude.requests,
  ]);
  expect(everything).not.toContain('ぬぬ');
  expect(everything).not.toContain('という絵文字の投稿');
});

describe('F-7 Lambda より手前の設定不備', () => {
  const unreached = (seen: Parameters<Turn>[0]) => {
    const { total } = series(seen, 'bbs_api_invocations');
    if (total !== 0) throw new Error('bbs-api が起動している');
    return must(
      logEvents(seen, 'bbs_api_access').find((event) => Number(event.status) >= 400),
      '失敗した要求',
    );
  };
  // 正常時の起動を数えないように、発生の直前からの metric を見る
  const first: Turn = (seen) => ({
    calls: [
      call.alarms(),
      [
        'get_metrics',
        { metrics: ['bbs_api_invocations'], start_time: openedAfter(seen), end_time: null },
      ],
      call.logs(seen, 'bbs_api_access'),
    ],
  });
  const openedAfter = (seen: Parameters<Turn>[0]) => {
    const [, at] = /検知した時刻: (\S+)（UTC）/.exec(seen.first)!;
    return new Date(Date.parse(at!) - 90_000).toISOString();
  };

  test('F-7a Lambda の呼び出しを許可する policy がないと分かる', async () => {
    const fn = world.state.functions['bbs-api'];
    const { permissions } = fn;

    const found = await runIncident(world, {
      inject: () => {
        delete fn.permissions;
        world.trail('RemovePermission20150331v2', 'lambda.amazonaws.com', {
          functionName: 'shbbs-bbs-api',
          statementId: 'AllowHttpApi',
          qualifier: 'live',
        });
      },
      alarms: ['shbbs-bbs-api-5xx', 'shbbs-probe-failure'],
      restore: () => {
        fn.permissions = permissions;
      },
      script: [
        first,
        (seen) => ({
          calls: [['get_lambda_config', { function: 'bbs-api' }], call.changes(seen, 'lambda')],
        }),
        (seen) => {
          const request = unreached(seen);
          const policy = seen.data('get_lambda_config').invoke_policy;
          if (policy !== null) throw new Error('policy がある');
          const change = configChange(seen, 'RemovePermission20150331v2');
          return {
            report: report({
              cause: `要求が Lambda に届いていません（${request.status} ${request.integrationError}）。呼び出しを許可する policy がなく、${change.time} に ${change.event_name} が実行されています`,
              actions: [action('apply_terraform', 'Lambda の permission を戻す')],
            }),
          };
        },
      ],
    });

    expect(found.report.cause).toContain('Lambda に届いていません（500 The IAM role');
    expect(found.report.cause).toContain('RemovePermission20150331v2');
    expect(found.report.actions[0]!.kind).toBe('apply_terraform');
  });

  test('F-7b HTTP API の route がないと分かる', async () => {
    const { routes } = world.state;

    const found = await runIncident(world, {
      inject: () => {
        world.state.routes = [];
        world.trail('DeleteRoute', 'apigateway.amazonaws.com', {
          apiId: 'abc123api',
          routeId: 'route1',
        });
      },
      alarms: ['shbbs-probe-failure'],
      restore: () => {
        world.state.routes = routes;
      },
      script: [
        first,
        (seen) => ({
          calls: [
            ['get_request_path_config', {}],
            ['get_deploy_history', { app: 'bbs-api' }],
            call.changes(seen, 'api_gateway'),
          ],
        }),
        (seen) => {
          const [latest] = seen.data('get_deploy_history').history as Deployment[];
          const file = { commit: latest!.commit, path: 'infra/bbs-api.tf' };
          return { calls: [['read_source_file', { ...file, start_line: null, line_count: null }]] };
        },
        (seen) => {
          const request = unreached(seen);
          const current = seen.data('get_request_path_config').routes as unknown[];
          if (current.length !== 0) throw new Error('route がある');
          const defined = must(
            (seen.data('read_source_file').lines as string[])
              .map((line) => /route_key\s+= "([^"]+)"/.exec(line)?.[1])
              .find(Boolean),
            'route_key',
          );
          const change = configChange(seen, 'DeleteRoute');
          return {
            report: report({
              cause: `要求が Lambda に届いていません（${request.status}）。route ${defined} がなく、${change.time} に ${change.event_name} が実行されています`,
              actions: [action('apply_terraform', 'HTTP API の route を戻す')],
            }),
          };
        },
      ],
    });

    expect(found.report.cause).toContain('Lambda に届いていません（404）');
    expect(found.report.cause).toContain(`route ${routeKey()} がなく`);
    expect(found.report.cause).toContain('DeleteRoute');
    expect(found.report.actions[0]!.kind).toBe('apply_terraform');
  });
});
