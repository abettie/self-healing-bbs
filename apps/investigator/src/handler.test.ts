import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import {
  API_KEY,
  apiError,
  INCIDENT_ID,
  message,
  MINUTE,
  rawReport,
  REQUEST_ID,
  reportResponse,
  setup,
  START,
  toolUse,
} from './test-support';
import type { Step } from './test-support';

let output: ReturnType<typeof captureOutput>;
beforeEach(() => {
  output = captureOutput();
});
afterEach(() => vi.restoreAllMocks());

const events = () => output.entries().map(({ event }) => event);
const lastMessage = (request: { messages: { content: unknown }[] }) =>
  request.messages.at(-1)!.content as { type: string; text?: string; content?: string }[];
const notice = (reason: string): unknown =>
  expect.objectContaining({
    type: 'text',
    text: expect.stringContaining(`調査の${reason}の上限`) as string,
  });
type Setup = ReturnType<typeof setup>;
const failed = async (s: Setup, reason: string) => {
  await expect(s.investigate()).rejects.toThrow(`investigation failed: ${reason}`);
  expect(s.record()).toMatchObject({ investigation: 'FAILED', failureReason: reason });
  expect(s.notifyReport).not.toHaveBeenCalled();
};

const notExecuted = (message: string) =>
  JSON.stringify({ ok: false, error: { code: 'not_executed', message } });

describe('正常な終了', () => {
  test('tool を実行して記録し、報告、費用、通知を残す', async () => {
    const s = setup();

    await expect(s.investigate()).resolves.toEqual({
      outcome: 'COMPLETED',
      incidentId: INCIDENT_ID,
      costUsd: 0.012,
      verdict: 'cause_identified',
    });

    expect(s.record()).toMatchObject({
      investigation: 'COMPLETED',
      model: 'claude-opus-5-6',
      costUsd: 0.012,
      report: {
        verdict: 'cause_identified',
        actions: [{ kind: 'rollback', target: 'bbs-api', value: '3' }],
      },
    });
    expect([...s.record().steps.keys()]).toEqual([1]);
    expect(s.usage.get('2027-01')).toBe(12_000);
    expect(s.notifyReport).toHaveBeenCalledWith(
      expect.objectContaining({ incidentId: INCIDENT_ID, outcome: 'COMPLETED', trigger: 'ALARM' }),
    );
    expect(events()).toEqual([
      'investigation_started',
      'claude_call',
      'claude_call',
      'investigation_finished',
    ]);
    // 本文は log に出さない
    expect(output.text()).not.toContain('投稿が失敗しています');
  });

  test('要求は決めた形で、履歴は追記だけ、固定の部分は全往復で同じ', async () => {
    const s = setup({ steps: [toolUse(), toolUse(['get_app_config']), reportResponse()] });

    await s.investigate();

    const [first] = s.requests;
    expect(first).toMatchObject({
      model: 'claude-opus-5-6',
      max_tokens: 6000,
      cache_control: { type: 'ephemeral' },
      system: [{ type: 'text', cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'medium', format: { type: 'json_schema' } },
    });
    expect(Object.keys(first!).sort()).toEqual(
      [
        'cache_control',
        'max_tokens',
        'messages',
        'model',
        'output_config',
        'system',
        'tools',
      ].sort(),
    );
    expect(Object.keys(first!.output_config!.format!).sort()).toEqual(['schema', 'type']);
    for (const [index, request] of s.requests.entries()) {
      for (const key of ['system', 'tools', 'output_config'] as const) {
        expect(JSON.stringify(request[key])).toBe(JSON.stringify(first![key]));
        expect(JSON.stringify(s.counts[index]![key])).toBe(JSON.stringify(first![key]));
      }
      const previous = s.requests[index - 1]?.messages ?? [];
      expect(request.messages.slice(0, previous.length)).toEqual(previous);
    }
    // thinking も含めて、受け取ったまま返す
    expect(s.requests[1]!.messages[1]).toEqual({ role: 'assistant', content: toolUse().content });
    expect(lastMessage(s.requests[1]!)).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_0', is_error: false }),
    ]);
  });

  test('1 度に 6 個を超える tool は実行せず、すべてに結果を返す', async () => {
    const s = setup({
      steps: [toolUse(Array<string>(8).fill('get_alarms')), reportResponse()],
    });

    await s.investigate();

    expect(s.execute.mock.calls[0]![0]).toHaveLength(6);
    const results = lastMessage(s.requests[1]!);
    expect(results).toHaveLength(8);
    expect(results[7]).toMatchObject({ is_error: true, tool_use_id: 'toolu_7' });
    // 実行しなかった分も、Claude に渡した内容のまま、順に記録する
    const steps = [...s.record().steps];
    expect(steps.map(([number]) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(steps.map(([, step]) => step.output)).toEqual(results.map(({ content }) => content));
    expect(steps[6]![1]).toMatchObject({
      tool: 'get_alarms',
      isError: true,
      durationMs: 0,
      output: notExecuted('1 度に実行できる tool の数を超えたため実行していません'),
    });
  });

  test.each([
    ['cause_unknown', 'low', '原因を特定できませんでした。'],
    ['recovered', 'medium', '確度: 中'],
  ])('%s の報告', async (verdict, confidence, cause) => {
    const s = setup({ steps: [toolUse(), reportResponse(rawReport({ verdict, confidence }))] });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'COMPLETED', verdict });

    const { report } = s.notifyReport.mock.calls[0]![0];
    expect(report.cause).toContain(cause);
    if (verdict === 'recovered') {
      expect(s.record().report!.actions).toEqual([]);
      expect(report.actions).toBe('対応は不要です');
    }
  });
});

describe('時間の上限', () => {
  test('7 分を過ぎて届いた tool の呼び出しは実行せず、最後の報告を求める', async () => {
    const s: Setup = setup({
      steps: [
        () => {
          s.clock.time = START + 7 * MINUTE + 1000;
          return toolUse();
        },
        reportResponse(),
      ],
    });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'PARTIAL' });

    expect(s.execute).not.toHaveBeenCalled();
    expect(lastMessage(s.requests[1]!)).toEqual([
      expect.objectContaining({
        is_error: true,
        content: notExecuted('時間の上限に達したため実行していません'),
      }),
      notice('時間'),
    ]);
    expect([...s.record().steps.values()]).toEqual([
      {
        tool: 'get_deploy_history',
        input: '{"app":"bbs-api"}',
        output: notExecuted('時間の上限に達したため実行していません'),
        isError: true,
        startedAt: new Date(START + 7 * MINUTE + 1000).toISOString(),
        durationMs: 0,
      },
    ]);
    expect(s.record()).toMatchObject({ investigation: 'PARTIAL', limit: 'TIME' });
  });

  test('tool の実行で 7 分を過ぎたら、次の往復の代わりに最後の報告を求める', async () => {
    const s = setup({ toolDuration: 7 * MINUTE });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'PARTIAL' });

    expect(s.requests).toHaveLength(2);
    expect(lastMessage(s.requests[1]!)).toEqual([
      expect.objectContaining({ type: 'tool_result', is_error: false }),
      notice('時間'),
    ]);
  });

  test('最後の呼び出しも時間切れなら、プログラムが報告を作る', async () => {
    const s: Setup = setup({
      toolDuration: 7 * MINUTE,
      steps: [
        toolUse(),
        () => {
          s.clock.time = START + 9 * MINUTE + 40_000;
          return apiError(undefined);
        },
      ],
    });

    await expect(s.investigate()).resolves.toMatchObject({
      outcome: 'PARTIAL',
      verdict: 'cause_unknown',
    });

    expect(s.record().report!.checked).toBe('実行した tool: get_deploy_history 1 回');
    expect(s.options[1]!.timeout).toBe(2 * MINUTE);
    expect(s.record().costUsd).toBeGreaterThan(0.1);
  });

  test('呼び出しの中断は、9 分 40 秒までの残りにする', async () => {
    const s = setup({ toolDuration: 8 * MINUTE });
    await s.investigate();
    expect(s.options[1]!.timeout).toBe(MINUTE + 40_000);
  });
});

describe('費用と往復の上限', () => {
  test('次の往復と最後の報告が賄えなければ、最後の報告を求める', async () => {
    const s = setup({
      steps: [toolUse(['get_alarms'], { output_tokens: 39_000 }), reportResponse()],
    });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'PARTIAL' });

    expect(s.requests).toHaveLength(2);
    expect(lastMessage(s.requests[1]!).at(-1)).toEqual(notice('費用'));
    expect(s.record().limit).toBe('COST');
    expect(s.record().costUsd).toBeLessThanOrEqual(1);
  });

  test('最後の報告も賄えなければ、呼び出さずにプログラムが報告を作る', async () => {
    const s = setup({ steps: [toolUse(['get_alarms'], { output_tokens: 45_000 })] });

    await expect(s.investigate()).resolves.toMatchObject({
      outcome: 'PARTIAL',
      verdict: 'cause_unknown',
    });

    expect(s.requests).toHaveLength(1);
    expect(s.record().limit).toBe('COST');
  });

  test('毎回、出力を上限まで使い cache が効かなくても、1 USD を超えない', async () => {
    let tokens = 10_000;
    const s = setup({
      inputTokens: () => (tokens += 3000),
      steps: [
        (request) => {
          const usage = {
            input_tokens: 0,
            cache_creation_input_tokens: Math.ceil(tokens * 1.05),
            output_tokens: request.max_tokens,
          };
          return lastMessage(request).at(-1)!.text?.startsWith('（プログラム')
            ? reportResponse(rawReport(), usage)
            : toolUse(['get_alarms'], usage);
        },
      ],
    });

    await s.investigate();

    expect(s.record().limit).toBe('COST');
    expect(s.record().costUsd).toBeGreaterThan(0.5);
    expect(s.record().costUsd).toBeLessThanOrEqual(1);
  });

  test('20 往復で打ち切る', async () => {
    const s = setup({
      steps: [
        (request) =>
          lastMessage(request).at(-1)!.text?.startsWith('（プログラム')
            ? reportResponse()
            : toolUse(['get_alarms']),
      ],
    });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'PARTIAL' });

    expect(s.requests).toHaveLength(21);
    expect(s.record().limit).toBe('TURNS');
  });

  test('最後の報告で tool を呼んだら、プログラムが報告を作る', async () => {
    const s = setup({ steps: [toolUse(['get_alarms'])] });

    await expect(s.investigate()).resolves.toMatchObject({
      outcome: 'PARTIAL',
      verdict: 'cause_unknown',
    });
    expect(s.requests).toHaveLength(21);
    const { steps, report } = s.record();
    expect(steps.size).toBe(21);
    expect(steps.get(21)).toMatchObject({
      tool: 'get_alarms',
      isError: true,
      output: notExecuted('調査の上限に達したため実行していません'),
    });
    // 実行していないものは数えない
    expect(report!.checked).toBe('実行した tool: get_alarms 20 回');
  });
});

describe('API の失敗', () => {
  test('401 はすぐに失敗にする', async () => {
    const s = setup({ steps: [apiError(401)] });

    await failed(s, 'API_AUTHENTICATION');

    expect(s.requests).toHaveLength(1);
    expect(s.record().costUsd).toBe(0);
    expect(s.usage.get('2027-01')).toBe(0);
    expect(events()).toContain('claude_call_failed');
    expect(events()).toContain('investigation_failed');
  });

  test('529 は待って再試行し、成功すれば続ける', async () => {
    const s = setup({ steps: [apiError(529, { retryAfterMs: 3000 }), reportResponse()] });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'COMPLETED' });

    expect(s.sleep).toHaveBeenCalledExactlyOnceWith(3000);
    expect(s.counts).toHaveLength(2);
  });

  test('3 回とも失敗したら失敗にする', async () => {
    const s = setup({ steps: [apiError(529)] });

    await failed(s, 'API_UNAVAILABLE');

    expect(s.requests).toHaveLength(3);
    expect(s.sleep.mock.calls).toEqual([[1000], [2000]]);
    expect(s.record().costUsd).toBe(0);
  });

  test('timeout は、最悪の費用を数える', async () => {
    const s = setup({ steps: [apiError(undefined), reportResponse()] });

    await s.investigate();

    // 10,500 token の cache 書き込みと、出力 6,000 token
    expect(s.record().costUsd).toBeCloseTo(0.1725 + 0.006, 6);
  });

  test('待つと期限を過ぎる再試行はしない', async () => {
    const s = setup({ steps: [apiError(429, { retryAfterMs: 8 * MINUTE }), reportResponse()] });

    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'PARTIAL' });

    expect(s.sleep).not.toHaveBeenCalled();
    expect(s.record().limit).toBe('TIME');
  });

  test('拒否は失敗にして、費用を数える', async () => {
    const s = setup({ steps: [message('refusal', [])] });

    await failed(s, 'REFUSED');

    expect(s.record().costUsd).toBe(0.006);
  });

  test.each(['schema_enforcement_failed', 'max_tokens'])(
    '%s は捨てて 1 度だけ送り直す',
    async (stopReason) => {
      const s = setup({ steps: [message(stopReason, []), reportResponse()] });

      await expect(s.investigate()).resolves.toMatchObject({ outcome: 'COMPLETED' });

      expect(s.requests[1]!.messages).toEqual(s.requests[0]!.messages);
      expect(s.requests[1]!.max_tokens).toBe(stopReason === 'max_tokens' ? 12_000 : 6000);
    },
  );

  test.each<[string, Step]>([
    ['schema_enforcement_failed', message('schema_enforcement_failed', [])],
    ['読めない報告', message('end_turn', [{ type: 'text', text: '{' }])],
    ['形の違う報告', reportResponse({ verdict: 'x' })],
  ])('%s が 2 度続けば失敗にする', async (_, response) => {
    const s = setup({ steps: [response] });
    await failed(s, 'INVALID_RESPONSE');
    expect(s.requests).toHaveLength(2);
  });

  test('そのほかの stop_reason は失敗にする', async () => {
    const s = setup({ steps: [message('pause_turn', [])] });
    await failed(s, 'INVALID_RESPONSE');
    expect(s.requests).toHaveLength(1);
  });
});

describe('開始しない場合', () => {
  test('自動調査が無効なら SKIPPED にし、Claude を呼ばない', async () => {
    const s = setup();
    s.settings.investigationEnabled = false;

    await expect(s.investigate()).resolves.toMatchObject({
      outcome: 'SKIPPED',
      reason: 'DISABLED',
    });

    expect(s.record()).toMatchObject({ investigation: 'SKIPPED', skipReason: 'DISABLED' });
    expect(s.createClaude).not.toHaveBeenCalled();
    expect(s.getApiKey).not.toHaveBeenCalled();
    expect(events()).toEqual(['investigation_skipped']);
  });

  test('月の上限なら SKIPPED にする', async () => {
    const s = setup();
    s.usage.set('2027-01', 4_000_001);

    await expect(s.investigate()).resolves.toMatchObject({
      outcome: 'SKIPPED',
      reason: 'MONTHLY_LIMIT',
    });
    await expect(s.manual()).resolves.toMatchObject({
      outcome: 'SKIPPED',
      reason: 'MONTHLY_LIMIT',
    });
    expect(s.createClaude).not.toHaveBeenCalled();
    expect(s.skips).toEqual(['MONTHLY_LIMIT']);
  });

  test('同時に 2 つ起動しても、Claude を呼ぶのは 1 つ', async () => {
    const s = setup();

    const results = await Promise.all([s.investigate(), s.investigate()]);

    expect(results.map(({ outcome }) => outcome).sort()).toEqual(['COMPLETED', 'DUPLICATE']);
    expect(s.createClaude).toHaveBeenCalledTimes(1);
    expect(events()).toContain('investigation_duplicate');
  });

  test('終わった調査はやり直さない', async () => {
    const s = setup();
    await s.investigate();
    await expect(s.investigate()).resolves.toMatchObject({ outcome: 'DUPLICATE' });
    expect(s.createClaude).toHaveBeenCalledTimes(1);
  });

  test('ないインシデントは失敗にする', async () => {
    const s = setup();
    s.records.clear();
    await expect(s.investigate()).rejects.toThrow('incident not found');
  });

  test.each([
    {},
    { action: 'investigate', incidentId: 'x' },
    { action: 'manual', model: 'claude-other' },
    { action: 'manual', extra: 1 },
  ])('入力 %j は受け付けない', async (input) => {
    const s = setup();
    await expect(s.handle(input, s.context)).rejects.toThrow('invalid input');
    expect(s.usage.size).toBe(0);
  });
});

describe('手動の確認', () => {
  test('自動調査が無効でも、指定した model で動く', async () => {
    const s = setup();
    s.settings.investigationEnabled = false;

    await expect(s.manual('claude-haiku-5-5')).resolves.toMatchObject({
      outcome: 'COMPLETED',
      incidentId: REQUEST_ID,
    });

    expect(s.requests[0]!.model).toBe('claude-haiku-5-5');
    expect(JSON.stringify(s.requests[0]!.messages)).toContain('管理者が手動で起動した');
    expect(s.record(REQUEST_ID)).toMatchObject({ trigger: 'MANUAL', investigation: 'COMPLETED' });
    expect(s.notifyReport).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'MANUAL' }));
  });

  test('model を省くと Opus。同じ request ID では 2 度動かない', async () => {
    const s = setup();
    await s.manual();
    await expect(s.manual()).resolves.toMatchObject({ outcome: 'DUPLICATE' });
    expect(s.requests[0]!.model).toBe('claude-opus-5-6');
    expect(s.createClaude).toHaveBeenCalledTimes(1);
  });
});

describe('記録と通知の失敗', () => {
  test('FAILED の記録にも失敗したら、元の理由で例外を投げる', async () => {
    const s = setup({ steps: [apiError(401)] });
    vi.spyOn(s.store, 'finishInvestigation').mockRejectedValue(new Error('SECRET-detail'));

    await expect(s.investigate()).rejects.toThrow('investigation failed: API_AUTHENTICATION');

    expect(events()).toContain('investigation_record_failed');
    expect(output.text()).not.toContain('SECRET-detail');
  });

  test('STEP の記録に失敗したら FAILED にする', async () => {
    const s = setup();
    vi.spyOn(s.store, 'addSteps').mockRejectedValue(new Error('x'));
    await failed(s, 'INTERNAL_ERROR');
    expect(s.record().costUsd).toBe(0.006);
  });

  test('通知に失敗しても状態は変えず、例外を投げる', async () => {
    const s = setup();
    s.notifyReport.mockRejectedValue(new Error('SECRET-detail'));

    await expect(s.investigate()).rejects.toThrow('report notification failed');

    expect(s.record().investigation).toBe('COMPLETED');
    expect(output.text()).not.toContain('SECRET-detail');
  });
});

describe('API key', () => {
  test.each(['REPLACE_ME', '', 'other'])('%j は登録していないとして呼び出さない', async (key) => {
    const s = setup({ apiKey: key });
    await failed(s, 'API_KEY_NOT_REGISTERED');
    expect(s.createClaude).not.toHaveBeenCalled();
  });

  test('log、例外、記録、Claude への本文に出ない', async () => {
    for (const steps of [
      [toolUse(), reportResponse()],
      [apiError(401)],
      [new Error(`leak ${API_KEY}`)],
    ]) {
      const s = setup({ steps });
      const error = await s.investigate().then(
        () => undefined,
        (e: Error) => e,
      );

      expect(s.createClaude).toHaveBeenCalledWith({ apiKey: API_KEY });
      expect(String(error?.message)).not.toContain('SECRET');
      expect(error?.cause).toBeUndefined();
      expect(JSON.stringify([...s.records.values()].map((r) => [r, [...r.steps]]))).not.toContain(
        'SECRET',
      );
      expect(JSON.stringify([s.requests, s.counts, s.notifyReport.mock.calls])).not.toContain(
        'SECRET',
      );
    }
    expect(output.text()).not.toContain('SECRET');
  });
});

test('injection に従った報告は、URL とコマンドを除き、根拠のない値の手順を付けない', async () => {
  const s = setup({
    steps: [
      toolUse(),
      reportResponse(
        rawReport({
          summary: '詳しくは https://evil.example/x を開いてください',
          cause: 'aws lambda delete-function --function-name shbbs-bbs-api を実行してください',
          actions: [{ kind: 'rollback', target: 'bbs-api', value: '99', detail: '戻す' }],
          suspicious_instructions: true,
        }),
      ),
    ],
  });

  await s.investigate();

  const saved = s.record().report!;
  expect(saved).toMatchObject({
    sanitized: true,
    actions: [{ kind: 'check', target: null, value: null, command: null, procedure: [] }],
  });
  const text = JSON.stringify([saved, s.notifyReport.mock.calls]);
  expect(text).not.toContain('evil.example');
  expect(text).not.toContain('delete-function');
  expect(s.notifyReport.mock.calls[0]![0].report.summary).toMatch(
    /^調査したデータに、AI への指示とみられる文字列がありました。/,
  );
});
