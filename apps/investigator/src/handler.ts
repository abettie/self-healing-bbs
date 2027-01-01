import type {
  IncidentStore,
  InvestigationTrigger,
  SkipReason,
} from '@self-healing-bbs/incident-store';
import type { ReportInput } from '@self-healing-bbs/notifier';
import { SafeError } from '@self-healing-bbs/shared';
import type { createLogger } from '@self-healing-bbs/shared';
import type { Context } from 'aws-lambda';
import { z } from 'zod';
import { ClaudeError } from './claude';
import type { Claude } from './claude';
import { investigate, InvestigationError } from './investigate';
import type { Budget, Tools } from './investigate';
import { MODELS } from './models';
import type { Model } from './models';
import type { InvestigationContext } from './prompt';
import { slackReport } from './report';

const DEFAULT_MODEL: Model = 'claude-opus-5-6';

const inputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('investigate'), incidentId: z.uuid() }),
  z.strictObject({ action: z.literal('manual'), model: z.enum(MODELS).optional() }),
]);

export const createHandler = ({
  store,
  getApiKey,
  createClaude,
  createTools,
  notifyReport,
  logger,
  now = () => new Date(),
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  store: IncidentStore;
  getApiKey: () => Promise<string>;
  createClaude: (options: { apiKey: string }) => Claude;
  createTools: () => Tools;
  notifyReport: (input: ReportInput) => Promise<void>;
  logger: ReturnType<typeof createLogger>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}) => {
  const run = async (
    incidentId: string,
    model: Model,
    context: InvestigationContext,
    startedAt: Date,
  ) => {
    const trigger: InvestigationTrigger = context.trigger;
    const budget: Budget = { spent: 0 };
    logger.info('Investigation started', { event: 'investigation_started', incidentId, model });

    let result;
    try {
      const apiKey = await getApiKey();
      // Terraform が作る仮の値のままでは、呼び出さない
      if (!apiKey.startsWith('sk-ant-')) throw new InvestigationError('API_KEY_NOT_REGISTERED');
      result = await investigate({
        model,
        context,
        claude: createClaude({ apiKey }),
        tools: createTools(),
        recordSteps: (firstNumber, steps) => store.addSteps(incidentId, firstNumber, steps, now()),
        logger,
        now,
        sleep,
        startedAt,
        budget,
      });
      await store.finishInvestigation({
        incidentId,
        startedAt,
        outcome: result.outcome,
        costMicroUsd: budget.spent,
        limit: result.limit,
        report: result.report,
        now: now(),
      });
    } catch (error) {
      const failureReason =
        error instanceof ClaudeError || error instanceof InvestigationError
          ? error.failureReason
          : 'INTERNAL_ERROR';
      try {
        await store.finishInvestigation({
          incidentId,
          startedAt,
          outcome: 'FAILED',
          costMicroUsd: budget.spent,
          failureReason,
          now: now(),
        });
      } catch (recordError) {
        // 元の失敗を隠さない。期限を過ぎれば incident-handler が FAILED にする
        logger.error('Failure could not be recorded', {
          event: 'investigation_record_failed',
          incidentId,
          error: recordError,
        });
      }
      logger.error('Investigation failed', {
        event: 'investigation_failed',
        incidentId,
        failureReason,
        costUsd: budget.spent / 1_000_000,
        error,
      });
      // cause を付けると、runtime が元の例外の message を出す
      throw new SafeError(`investigation failed: ${failureReason}`);
    }

    const { outcome, limit, report, turns } = result;
    const costUsd = budget.spent / 1_000_000;
    const { verdict } = report;
    logger.info('Investigation finished', {
      event: 'investigation_finished',
      incidentId,
      model,
      outcome,
      limit,
      verdict,
      turns,
      costUsd,
    });
    try {
      await notifyReport({ incidentId, outcome, trigger, report: slackReport(report) });
    } catch (error) {
      // 記録は残っているので、状態は変えない
      logger.error('Report notification failed', {
        event: 'report_notification_failed',
        incidentId,
        error,
      });
      throw new SafeError('report notification failed');
    }
    return { outcome, incidentId, costUsd, verdict };
  };

  const skipped = (incidentId: string, reason: SkipReason) => {
    logger.info('Investigation skipped', {
      event: 'investigation_skipped',
      incidentId,
      reason,
    });
    return { outcome: 'SKIPPED' as const, incidentId, reason };
  };

  const duplicate = (incidentId: string) => {
    logger.info('Investigation already started', {
      event: 'investigation_duplicate',
      incidentId,
    });
    return { outcome: 'DUPLICATE' as const, incidentId };
  };

  const automatic = async (incidentId: string) => {
    const found = await store.loadInvestigation(incidentId);
    if (!found) throw new SafeError('incident not found');
    const { incident, investigation, investigationEnabled } = found;
    if (investigation !== 'PENDING') return duplicate(incidentId);

    const skip = async (reason: SkipReason) =>
      (await store.skipInvestigation({ incident, reason, now: now() }))
        ? skipped(incidentId, reason)
        : duplicate(incidentId);
    if (!investigationEnabled) return skip('DISABLED');

    const startedAt = now();
    const start = await store.startInvestigation({
      incidentId,
      model: DEFAULT_MODEL,
      now: startedAt,
    });
    if (start === 'DUPLICATE') return duplicate(incidentId);
    if (start === 'MONTHLY_LIMIT') return skip('MONTHLY_LIMIT');
    const { openedAt, alarmNames } = incident;
    return run(incidentId, DEFAULT_MODEL, { trigger: 'ALARM', openedAt, alarmNames }, startedAt);
  };

  // 管理者の明示的な操作なので、自動調査が無効でも動く
  const manual = async (incidentId: string, model: Model) => {
    const startedAt = now();
    const start = await store.startManual({ incidentId, model, now: startedAt });
    if (start === 'DUPLICATE') return duplicate(incidentId);
    if (start === 'MONTHLY_LIMIT') return skipped(incidentId, 'MONTHLY_LIMIT');
    return run(
      incidentId,
      model,
      { trigger: 'MANUAL', openedAt: startedAt.toISOString(), alarmNames: [] },
      startedAt,
    );
  };

  return async (input: unknown, context: Context) => {
    logger.addContext(context);
    try {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) throw new SafeError('invalid input');
      return parsed.data.action === 'investigate'
        ? await automatic(parsed.data.incidentId)
        : await manual(context.awsRequestId, parsed.data.model ?? DEFAULT_MODEL);
    } catch (error) {
      if (error instanceof SafeError) throw error;
      // runtime は例外の message を出すので、ARN などを含みうるものは包み直す
      logger.error('Investigator failed', { event: 'investigator_failed', error });
      throw new SafeError('investigator failed');
    }
  };
};
