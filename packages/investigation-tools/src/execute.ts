import type { z } from 'zod';
import type { ToolClients } from './clients';
import { createListConfigChanges } from './changes';
import { getAppConfig, getDeployHistory } from './parameters';
import { searchLogs } from './logs';
import { getAlarms, getMetrics } from './metrics';
import { getBbsApiPermissions, getLambdaConfig, getRequestPathConfig } from './resources';
import { clip, sanitize } from './sanitize';
import { toInputSchema } from './schema';
import { createSourceTools } from './source';
import type { InvestigationTargets } from './targets';
import { type Tool, ToolError, type ToolOutput } from './tool';

const MAX_OUTPUT_LENGTH = 10_000;
const MAX_INPUT_LENGTH = 2000;
const CONCURRENCY = 3;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  strict: true;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolCallRecord {
  toolUseId: string;
  tool: string;
  input: string;
  output: string;
  isError: boolean;
  startedAt: string;
  durationMs: number;
}

export const toToolResult = ({ toolUseId, output, isError }: ToolCallRecord) => ({
  type: 'tool_result' as const,
  tool_use_id: toolUseId,
  content: output,
  is_error: isError,
});

/** fits を満たす最大の整数（0 以上 max 以下）。 */
const largest = (max: number, fits: (n: number) => boolean) => {
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
};

const render = (result: ToolOutput, maxStringLength: number | undefined): string => {
  const data = sanitize(result.data, maxStringLength) as Record<string, unknown>;
  const items = result.items
    ? (sanitize(result.items.values, maxStringLength) as unknown[])
    : undefined;
  const baseOmitted = result.omittedItems ?? 0;
  const envelope = (untrusted: Record<string, unknown>, omitted: number, cut: boolean) =>
    JSON.stringify({
      ok: true,
      truncated: cut || omitted > 0 || (result.truncated ?? false),
      notes: result.notes ?? [],
      omitted_items: omitted || undefined,
      untrusted_data: untrusted,
    });
  const fits = (output: string) => output.length <= MAX_OUTPUT_LENGTH;

  const withItems = (count: number) =>
    envelope(
      items ? { ...data, [result.items!.key]: items.slice(0, count) } : data,
      baseOmitted + (items?.length ?? 0) - count,
      false,
    );
  const full = withItems(items?.length ?? 0);
  if (fits(full)) return full;
  if (items && fits(withItems(0))) {
    return withItems(largest(items.length, (count) => fits(withItems(count))));
  }

  const text = JSON.stringify(data);
  const preview = (length: number) =>
    envelope(
      { preview: text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') },
      baseOmitted + (items?.length ?? 0),
      true,
    );
  return preview(largest(text.length, (length) => fits(preview(length))));
};

// 入力の値は含めない
const REASONS: Record<string, string> = {
  invalid_type: '型が違います',
  invalid_value: '許可した値ではありません',
  invalid_format: '形式が違います',
  too_small: '範囲外です',
  too_big: '範囲外です',
  unrecognized_keys: '未知の項目があります',
};

const invalidInput = (error: z.ZodError) =>
  new ToolError(
    'invalid_input',
    error.issues
      .map((issue) => {
        const reason = issue.code === 'custom' ? issue.message : REASONS[issue.code];
        return `${issue.path.join('.') || '(全体)'}: ${reason ?? '不正な値です'}`;
      })
      .join('、'),
  );

const timeoutError = () => new ToolError('timeout', '時間内に終わりませんでした');

const renderError = (error: unknown): string => {
  const failure = (code: string, message: string, awsError?: string) =>
    JSON.stringify({ ok: false, error: { code, message, aws_error: awsError } });

  if (error instanceof ToolError) return failure(error.code, error.message);
  if (!(error instanceof Error)) return failure('internal_error', '内部のエラーです');
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    const { code, message } = timeoutError();
    return failure(code, message);
  }
  // AWS の message は ARN を含むので、名前だけを返す
  if ('$metadata' in error || '$fault' in error) {
    return failure(
      'aws_error',
      'AWS の呼び出しが失敗しました',
      ERROR_NAME.test(error.name) ? error.name : undefined,
    );
  }
  return failure('internal_error', '内部のエラーです');
};

const recordInput = (input: unknown): string => {
  try {
    const json = JSON.stringify(sanitize(input)) as string | undefined;
    return Array.from(json ?? 'null')
      .slice(0, MAX_INPUT_LENGTH)
      .join('');
  } catch {
    return '"[記録できない入力]"';
  }
};

const toRecord = (
  call: ToolCall,
  result: Pick<ToolCallRecord, 'output' | 'isError' | 'durationMs'> & { startedAt: number },
): ToolCallRecord => ({
  toolUseId: call.id,
  tool: clip(sanitize(call.name) as string, 128),
  input: recordInput(call.input),
  ...result,
  startedAt: new Date(result.startedAt).toISOString(),
});

/** 実行しなかった呼び出しの記録。message には固定の文を入れる。 */
export const skippedRecord = (call: ToolCall, message: string, now: Date): ToolCallRecord =>
  toRecord(call, {
    output: renderError(new ToolError('not_executed', message)),
    isError: true,
    startedAt: now.getTime(),
    durationMs: 0,
  });

export const createInvestigationTools = ({
  targets,
  clients,
  now = Date.now,
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  targets: InvestigationTargets;
  clients: ToolClients;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}) => {
  const tools: Tool[] = [
    searchLogs,
    getMetrics,
    getAlarms,
    getLambdaConfig,
    getAppConfig,
    getDeployHistory,
    getBbsApiPermissions,
    getRequestPathConfig,
    createListConfigChanges(),
    ...createSourceTools(),
  ];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const definitions: ToolDefinition[] = tools.map(({ name, description, schema }) => ({
    name,
    description,
    input_schema: toInputSchema(schema),
    strict: true,
  }));

  // SDK が中断に応じなくても、時間が来たら戻る
  const runWithTimeout = async (tool: Tool, input: unknown, outer: AbortSignal | undefined) => {
    const controller = new AbortController();
    const abort = () => controller.abort(timeoutError());
    const timer = setTimeout(abort, tool.timeoutMs);
    outer?.addEventListener('abort', abort);
    try {
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(timeoutError()));
      });
      return await Promise.race([
        tool.run(input, { clients, targets, now, sleep, signal: controller.signal }),
        aborted,
      ]);
    } catch (error) {
      throw controller.signal.aborted ? timeoutError() : error;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', abort);
    }
  };

  const executeOne = async (
    call: ToolCall,
    signal: AbortSignal | undefined,
  ): Promise<ToolCallRecord> => {
    const startedAt = now();
    let output: string;
    let isError = false;
    try {
      if (signal?.aborted) throw timeoutError();
      const tool = byName.get(call.name);
      if (!tool) throw new ToolError('unknown_tool', '存在しない tool です');
      const input = tool.schema.safeParse(call.input);
      if (!input.success) throw invalidInput(input.error);
      output = render(await runWithTimeout(tool, input.data, signal), tool.maxStringLength);
    } catch (error) {
      output = renderError(error);
      isError = true;
    }
    return toRecord(call, { output, isError, startedAt, durationMs: now() - startedAt });
  };

  const execute = async (
    calls: ToolCall[],
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<ToolCallRecord[]> => {
    const records = new Array<ToolCallRecord>(calls.length);
    const queue = calls.entries();
    const worker = async () => {
      for (const [index, call] of queue) records[index] = await executeOne(call, signal);
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return records;
  };

  return { definitions, execute };
};
