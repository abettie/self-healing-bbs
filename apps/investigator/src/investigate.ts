import type {
  InvestigationLimit,
  InvestigationReport,
  InvestigationStep,
} from '@self-healing-bbs/incident-store';
import { INVESTIGATION_BUDGET_MICRO_USD } from '@self-healing-bbs/incident-store';
import type {
  createInvestigationTools,
  ToolCallRecord,
} from '@self-healing-bbs/investigation-tools';
import { skippedRecord, toToolResult } from '@self-healing-bbs/investigation-tools';
import { SafeError } from '@self-healing-bbs/shared';
import type { createLogger } from '@self-healing-bbs/shared';
import { ClaudeError } from './claude';
import type { CallOptions, Claude, Message, MessageRequest } from './claude';
import { costOf, expectedCost, inputTotal, worstCost } from './models';
import type { Model } from './models';
import { finalNotice, firstMessage, SYSTEM_PROMPT } from './prompt';
import type { InvestigationContext } from './prompt';
import { fallbackReport, REPORT_FORMAT, validateReport } from './report';

// 開始からの経過時間
const RESEARCH_DEADLINE_MS = 7 * 60_000;
const TOOL_DEADLINE_MS = 7.5 * 60_000;
const API_DEADLINE_MS = 9 * 60_000 + 40_000;
const CALL_TIMEOUT_MS = 2 * 60_000;

const MAX_TURNS = 20;
const MAX_TOOLS_PER_TURN = 6;
const MAX_TOKENS = 6000;
const RETRY_MAX_TOKENS = 12_000;
const EXPECTED_OUTPUT_TOKENS = 2000;
const MAX_ATTEMPTS = 3;

export type Tools = Pick<ReturnType<typeof createInvestigationTools>, 'definitions' | 'execute'>;

/** 使った費用（micro USD）。失敗しても読めるように、呼び出し側が持つ */
export interface Budget {
  spent: number;
}

export interface InvestigationResult {
  outcome: 'COMPLETED' | 'PARTIAL';
  limit?: InvestigationLimit;
  report: InvestigationReport;
  turns: number;
}

export class InvestigationError extends SafeError {
  readonly failureReason: 'REFUSED' | 'INVALID_RESPONSE' | 'API_KEY_NOT_REGISTERED';

  constructor(failureReason: InvestigationError['failureReason']) {
    super('investigation could not continue');
    this.failureReason = failureReason;
  }
}

class LimitError extends Error {
  readonly limit: InvestigationLimit;

  constructor(limit: InvestigationLimit) {
    super('investigation limit');
    this.limit = limit;
  }
}

type Messages = MessageRequest['messages'];
type Content = Exclude<Messages[number]['content'], string>;
type ToolUse = Extract<Message['content'][number], { type: 'tool_use' }>;

const parseJson = (text: string | undefined): unknown => {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return undefined;
  }
};

export const investigate = async ({
  model,
  context,
  claude,
  tools,
  recordSteps,
  logger,
  now,
  sleep,
  startedAt,
  budget,
}: {
  model: Model;
  context: InvestigationContext;
  claude: Claude;
  tools: Tools;
  recordSteps: (firstNumber: number, steps: InvestigationStep[]) => Promise<void>;
  logger: ReturnType<typeof createLogger>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  startedAt: Date;
  budget: Budget;
}): Promise<InvestigationResult> => {
  const elapsed = () => now().getTime() - startedAt.getTime();
  const messages: Messages = [
    { role: 'user', content: [{ type: 'text', text: firstMessage(context, now()) }] },
  ];
  // 報告に使うのは、実行した分だけ。記録の連番は、実行しなかった分も数える
  const executed: InvestigationStep[] = [];
  let recorded = 0;
  let limit: InvestigationLimit | undefined;
  let turns = 0;
  let cachedTokens = 0;
  let maxTokens = MAX_TOKENS;
  let resent = false;

  // 途中で変えると prompt caching が効かず、履歴の thinking も使えなくなるので、全往復で同じにする
  const common = {
    model,
    system: [
      { type: 'text' as const, text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } },
    ],
    cache_control: { type: 'ephemeral' as const },
    tools: tools.definitions as unknown as MessageRequest['tools'],
    output_config: { effort: 'medium' as const, format: REPORT_FORMAT },
  };

  const deadline = () => (limit ? API_DEADLINE_MS : RESEARCH_DEADLINE_MS);

  const callOptions = (): CallOptions => {
    const timeout = Math.min(CALL_TIMEOUT_MS, Math.floor(API_DEADLINE_MS - elapsed()));
    if (timeout <= 0) throw new LimitError('TIME');
    return { signal: AbortSignal.timeout(timeout), timeout };
  };

  const checkTime = () => {
    if (elapsed() >= deadline()) throw new LimitError('TIME');
    if (!limit && turns >= MAX_TURNS) throw new LimitError('TURNS');
  };

  const checkCost = (inputTokens: number, worst: number) => {
    const remaining = INVESTIGATION_BUDGET_MICRO_USD - budget.spent;
    if (worst > remaining) throw new LimitError('COST');
    if (limit) return;
    // 最後の報告を書く費用を残す
    const expected = expectedCost(model, inputTokens, cachedTokens, EXPECTED_OUTPUT_TOKENS);
    const final = worstCost(model, inputTokens + EXPECTED_OUTPUT_TOKENS, MAX_TOKENS);
    if (expected + final > remaining) throw new LimitError('COST');
  };

  const call = async (): Promise<Message> => {
    for (let attempt = 1; ; attempt += 1) {
      // 送った後の失敗だけ、課金された可能性がある
      let sent = 0;
      try {
        checkTime();
        const { system, cache_control, output_config } = common;
        const inputTokens = await claude.countTokens(
          { model, system, cache_control, output_config, tools: common.tools, messages },
          callOptions(),
        );
        const worst = worstCost(model, inputTokens, maxTokens);
        checkCost(inputTokens, worst);
        checkTime();
        const options = callOptions();
        const requestedAt = now().getTime();
        sent = worst;
        const message = await claude.createMessage(
          { ...common, max_tokens: maxTokens, messages: [...messages] },
          options,
        );
        const cost = costOf(model, message.usage);
        budget.spent += cost;
        cachedTokens = inputTotal(message.usage);
        if (!limit) turns += 1;
        logger.info('Claude called', {
          event: 'claude_call',
          turn: turns,
          stopReason: message.stop_reason,
          inputTokens: message.usage.input_tokens,
          cacheCreationInputTokens: message.usage.cache_creation_input_tokens,
          cacheReadInputTokens: message.usage.cache_read_input_tokens,
          outputTokens: message.usage.output_tokens,
          costUsd: cost / 1_000_000,
          durationMs: now().getTime() - requestedAt,
        });
        return message;
      } catch (error) {
        if (!(error instanceof ClaudeError)) throw error;
        const cost = error.billable === 'UNKNOWN' ? sent : 0;
        budget.spent += cost;
        logger.warn('Claude call failed', {
          event: 'claude_call_failed',
          errorName: error.errorName,
          httpStatusCode: error.status,
          requestId: error.requestId,
          costUsd: cost / 1_000_000,
        });
        if (!error.retryable || attempt >= MAX_ATTEMPTS) throw error;
        const wait = error.retryAfterMs ?? 1000 * 2 ** (attempt - 1);
        if (elapsed() + wait >= deadline()) throw new LimitError('TIME');
        await sleep(wait);
      }
    }
  };

  // records の先頭の ran 件が、実行した分
  const record = async (records: ToolCallRecord[], ran: number) => {
    const added = records.map(({ tool, input, output, isError, startedAt: at, durationMs }) => ({
      tool,
      input,
      output,
      isError,
      startedAt: at,
      durationMs,
    }));
    const firstNumber = recorded + 1;
    recorded += added.length;
    executed.push(...added.slice(0, ran));
    await recordSteps(firstNumber, added);
  };

  const skip = (uses: ToolUse[], reason: string) =>
    uses.map((use) => skippedRecord(use, reason, now()));

  // すべての tool_use を記録して、結果を返す
  const runTools = async (uses: ToolUse[]) => {
    if (elapsed() >= RESEARCH_DEADLINE_MS) {
      const records = skip(uses, '時間の上限に達したため実行していません');
      await record(records, 0);
      return records.map(toToolResult);
    }
    const remaining = Math.floor(TOOL_DEADLINE_MS - elapsed());
    const ran = await tools.execute(uses.slice(0, MAX_TOOLS_PER_TURN), {
      signal: AbortSignal.timeout(remaining),
    });
    const records = [
      ...ran,
      ...skip(
        uses.slice(MAX_TOOLS_PER_TURN),
        '1 度に実行できる tool の数を超えたため実行していません',
      ),
    ];
    await record(records, ran.length);
    return records.map(toToolResult);
  };

  // 最後の user の message に足して、最後の報告を求める
  const enterFinalPhase = (reason: InvestigationLimit) => {
    limit = reason;
    maxTokens = MAX_TOKENS;
    const last = messages.at(-1)!;
    messages[messages.length - 1] = {
      role: 'user',
      content: [...(last.content as Content), { type: 'text', text: finalNotice(reason) }],
    };
  };

  const fallback = (): InvestigationResult => ({
    outcome: 'PARTIAL',
    limit: limit!,
    report: fallbackReport(executed, limit!),
    turns,
  });

  for (;;) {
    let message: Message;
    try {
      message = await call();
    } catch (error) {
      if (!(error instanceof LimitError)) throw error;
      if (limit) return fallback();
      enterFinalPhase(error.limit);
      continue;
    }
    maxTokens = MAX_TOKENS;
    const { stop_reason: stopReason, content } = message;

    if (stopReason === 'refusal') {
      logger.warn('Claude refused', {
        event: 'claude_refused',
        category: message.stop_details?.category,
      });
      throw new InvestigationError('REFUSED');
    }
    if (stopReason === 'tool_use') {
      const uses = content.filter((block) => block.type === 'tool_use');
      if (limit) {
        await record(skip(uses, '調査の上限に達したため実行していません'), 0);
        return fallback();
      }
      if (!uses.length) throw new InvestigationError('INVALID_RESPONSE');
      // 空の thinking も含めて、受け取ったまま返す
      messages.push({ role: 'assistant', content });
      const late = elapsed() >= RESEARCH_DEADLINE_MS;
      messages.push({ role: 'user', content: await runTools(uses) });
      if (late) enterFinalPhase('TIME');
      continue;
    }
    if (stopReason === 'end_turn') {
      const text = content.filter((block) => block.type === 'text').at(-1)?.text;
      const report = validateReport(parseJson(text), executed);
      if (report) return { outcome: limit ? 'PARTIAL' : 'COMPLETED', limit, report, turns };
    } else if (stopReason !== 'max_tokens' && stopReason !== 'schema_enforcement_failed') {
      throw new InvestigationError('INVALID_RESPONSE');
    }
    // 応答を捨てて、調査全体で 1 度だけ送り直す
    if (resent) throw new InvestigationError('INVALID_RESPONSE');
    resent = true;
    if (stopReason === 'max_tokens') maxTokens = RETRY_MAX_TOKENS;
  }
};
