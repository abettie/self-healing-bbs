import { isMonthlyLimitReached, usageMonth } from '@self-healing-bbs/incident-store';
import type {
  Incident,
  IncidentStore,
  InvestigationReport,
  InvestigationStatus,
  InvestigationStep,
  SkipReason,
} from '@self-healing-bbs/incident-store';
import type { ReportInput } from '@self-healing-bbs/notifier';
import { createLogger } from '@self-healing-bbs/shared';
import type { Context } from 'aws-lambda';
import { vi } from 'vitest';
import { ClaudeError } from './claude';
import type { CallOptions, Claude, CountRequest, Message, MessageRequest } from './claude';
import { createHandler } from './handler';
import type { Tools } from './investigate';

export const START = Date.parse('2027-01-01T01:00:00.000Z');
export const INCIDENT_ID = '0193f000-0000-7000-8000-000000000001';
export const REQUEST_ID = 'e4b46cbf-b738-4aa0-8880-a18cdf61200e';
export const API_KEY = 'sk-ant-api03-SECRET-test-key';
export const MINUTE = 60_000;

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface MemoryRecord {
  incident: Incident;
  investigation: InvestigationStatus;
  model?: string;
  trigger?: 'MANUAL';
  skipReason?: SkipReason;
  costUsd?: number;
  limit?: string;
  failureReason?: string;
  report?: InvestigationReport;
  steps: Map<number, InvestigationStep>;
}

/** 開始と終了の条件を本物と同じにした、メモリ上の store */
export const createMemoryStore = () => {
  const records = new Map<string, MemoryRecord>();
  const usage = new Map<string, number>();
  const settings = { investigationEnabled: true };
  const skips: SkipReason[] = [];

  const add = (incidentId: string, investigation: InvestigationStatus = 'PENDING') => {
    records.set(incidentId, {
      incident: {
        incidentId,
        status: 'OPEN',
        openedAt: new Date(START - MINUTE).toISOString(),
        alarmNames: ['shbbs-bbs-api-5xx'],
      },
      investigation,
      steps: new Map(),
    });
  };

  const reserve = (now: Date) => {
    const month = usageMonth(now);
    const spent = usage.get(month) ?? 0;
    if (isMonthlyLimitReached(spent)) return false;
    usage.set(month, spent + 1_000_000);
    return true;
  };

  const store: Pick<
    IncidentStore,
    | 'loadInvestigation'
    | 'startInvestigation'
    | 'startManual'
    | 'skipInvestigation'
    | 'addSteps'
    | 'finishInvestigation'
  > = {
    async loadInvestigation(incidentId) {
      await yieldTurn();
      const record = records.get(incidentId);
      return (
        record && {
          incident: structuredClone(record.incident),
          investigation: record.investigation,
          investigationEnabled: settings.investigationEnabled,
        }
      );
    },
    async startInvestigation({ incidentId, model, now }) {
      await yieldTurn();
      const record = records.get(incidentId)!;
      if (record.investigation !== 'PENDING') return 'DUPLICATE';
      if (!reserve(now)) return 'MONTHLY_LIMIT';
      Object.assign(record, { investigation: 'RUNNING', model });
      return 'STARTED';
    },
    async startManual({ incidentId, model, now }) {
      await yieldTurn();
      if (records.has(incidentId)) return 'DUPLICATE';
      if (!reserve(now)) return 'MONTHLY_LIMIT';
      add(incidentId, 'RUNNING');
      Object.assign(records.get(incidentId)!, { model, trigger: 'MANUAL' });
      return 'STARTED';
    },
    async skipInvestigation({ incident, reason }) {
      await yieldTurn();
      const record = records.get(incident.incidentId)!;
      if (record.investigation !== 'PENDING') return false;
      Object.assign(record, { investigation: 'SKIPPED', skipReason: reason });
      skips.push(reason);
      return true;
    },
    async addSteps(incidentId, firstNumber, steps) {
      await yieldTurn();
      steps.forEach((step, i) => records.get(incidentId)!.steps.set(firstNumber + i, step));
    },
    async finishInvestigation({ incidentId, startedAt, outcome, costMicroUsd, ...rest }) {
      await yieldTurn();
      const record = records.get(incidentId)!;
      if (record.investigation !== 'RUNNING') throw new Error('not running');
      const { limit, failureReason, report } = rest;
      Object.assign(
        record,
        structuredClone({
          investigation: outcome,
          costUsd: costMicroUsd / 1_000_000,
          limit,
          failureReason,
          report,
        }),
      );
      const month = usageMonth(startedAt);
      usage.set(month, usage.get(month)! + costMicroUsd - 1_000_000);
    },
  };

  return { store: store as IncidentStore, records, usage, settings, skips, add };
};

export const rawReport = (override: object = {}) => ({
  verdict: 'cause_identified',
  confidence: 'high',
  summary: '投稿が失敗しています',
  impact: '投稿できません',
  cause: '直前のデプロイです',
  evidence: [{ tool: 'get_deploy_history', fact: 'version 4 をデプロイした' }],
  actions: [{ kind: 'rollback', target: 'bbs-api', value: '3', detail: '直前の version に戻す' }],
  checked: 'アラームとログ',
  unresolved: 'なし',
  suspicious_instructions: false,
  ...override,
});

const usageOf = (override: Partial<Message['usage']> = {}) =>
  ({
    input_tokens: 1000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 100,
    ...override,
  }) as Message['usage'];

export const message = (
  stopReason: string,
  content: object[],
  usage: Partial<Message['usage']> = {},
) => ({ stop_reason: stopReason, content, usage: usageOf(usage) }) as unknown as Message;

export const reportResponse = (
  report: object = rawReport(),
  usage: Partial<Message['usage']> = {},
) =>
  message(
    'end_turn',
    [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'text', text: JSON.stringify(report) },
    ],
    usage,
  );

export const toolUse = (
  names: string[] = ['get_deploy_history'],
  usage: Partial<Message['usage']> = {},
) =>
  message(
    'tool_use',
    [
      { type: 'thinking', thinking: '', signature: 'sig' },
      ...names.map((name, i) => ({
        type: 'tool_use',
        id: `toolu_${i}`,
        name,
        input: TOOL_INPUTS[name] ?? {},
      })),
    ],
    usage,
  );

export const apiError = (
  status: number | undefined,
  override: Partial<ConstructorParameters<typeof ClaudeError>[0]> = {},
) =>
  new ClaudeError({
    errorName: 'APIError',
    status,
    failureReason:
      status === 401
        ? 'API_AUTHENTICATION'
        : status === 429
          ? 'API_RATE_LIMITED'
          : 'API_UNAVAILABLE',
    billable: status === undefined || status === 500 ? 'UNKNOWN' : 'NONE',
    retryable: status !== 401,
    ...override,
  });

/** 応答か例外を返す。関数なら、呼ばれた時点で評価する */
export type Step = Message | Error | ((request: MessageRequest) => Message | Error);

const ENVELOPES: Record<string, object> = {
  get_deploy_history: { history: [{ version: '4', previousVersion: '3' }] },
  get_app_config: {
    parameters: [
      { name: 'title-max-length', value: '1', version: 7, history: [{ value: '100' }] },
      { name: 'body-max-length', value: '5000', version: 2, history: [{ value: '10000' }] },
    ],
  },
};

export const TOOL_INPUTS: Record<string, object> = {
  get_deploy_history: { app: 'bbs-api' },
  get_lambda_config: { function: 'bbs-api' },
};

export const toolOutput = (name: string) =>
  JSON.stringify({ ok: true, untrusted_data: ENVELOPES[name] ?? {} });

export const setup = ({
  steps = [toolUse(), reportResponse()],
  inputTokens = () => 10_000,
  toolDuration = 0,
  apiKey = API_KEY,
}: {
  steps?: Step[];
  inputTokens?: (request: CountRequest) => number;
  toolDuration?: number;
  apiKey?: string;
} = {}) => {
  const memory = createMemoryStore();
  memory.add(INCIDENT_ID);
  const clock = { time: START };
  const requests: MessageRequest[] = [];
  const counts: CountRequest[] = [];
  const options: CallOptions[] = [];
  const queue = [...steps];

  const claude: Claude = {
    countTokens: (request) => {
      counts.push(structuredClone(request));
      return Promise.resolve(inputTokens(request));
    },
    createMessage: (request, callOptions) => {
      requests.push(structuredClone(request));
      options.push(callOptions);
      // 最後の 1 つは繰り返し返す
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      const result = typeof next === 'function' ? next(request) : next;
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
  const execute = vi.fn<Tools['execute']>((calls) => {
    clock.time += toolDuration;
    return Promise.resolve(
      calls.map((call) => ({
        toolUseId: call.id,
        tool: call.name,
        input: JSON.stringify(call.input),
        output: toolOutput(call.name),
        isError: false,
        startedAt: new Date(clock.time).toISOString(),
        durationMs: toolDuration,
      })),
    );
  });
  const tools: Tools = {
    definitions: [
      { name: 'get_alarms', description: 'd', input_schema: { type: 'object' }, strict: true },
    ],
    execute,
  };
  const getApiKey = vi.fn(() => Promise.resolve(apiKey));
  const createClaude = vi.fn(() => claude);
  const notifyReport = vi.fn<(input: ReportInput) => Promise<void>>(() => Promise.resolve());
  const sleep = vi.fn((ms: number) => {
    clock.time += ms;
    return Promise.resolve();
  });
  const handle = createHandler({
    store: memory.store,
    getApiKey,
    createClaude,
    createTools: () => tools,
    notifyReport,
    logger: createLogger('test'),
    now: () => new Date(clock.time),
    sleep,
  });
  const context = { awsRequestId: REQUEST_ID, functionName: 'test' } as Context;
  const investigate = () => handle({ action: 'investigate', incidentId: INCIDENT_ID }, context);
  const manual = (model?: string) => handle({ action: 'manual', model }, context);
  const record = (id = INCIDENT_ID) => memory.records.get(id)!;

  return {
    ...memory,
    clock,
    requests,
    counts,
    options,
    execute,
    getApiKey,
    createClaude,
    notifyReport,
    sleep,
    handle,
    context,
    investigate,
    manual,
    record,
  };
};
