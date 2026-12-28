import { LogFormatter, LogItem, Logger } from '@aws-lambda-powertools/logger';
import type {
  ConstructorOptions,
  LogAttributes,
  LogItemExtraInput,
  LogItemMessage,
  UnformattedAttributes,
} from '@aws-lambda-powertools/logger/types';
import { redactEntry } from './redact';
import { SafeError } from './safe-error';

const MAX_STACK_FRAMES = 20;
const MAX_CAUSE_DEPTH = 3;
// message の一部が行として残らないように、file の位置を持つ行だけを採る
const STACK_FRAME = /^ {4}at (?:async |.*\()?(?:file:|node:|\/|\.{1,2}\/)[^()]*:\d+:\d+\)?$/;
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

const stackFrames = (stack: unknown, message: unknown): string[] => {
  if (typeof stack !== 'string') return [];
  // stack の先頭には message が入るので、行に分ける前に取り除く
  const at = typeof message === 'string' && message !== '' ? stack.indexOf(message) : -1;
  const rest = typeof message === 'string' && at >= 0 ? stack.slice(at + message.length) : stack;
  return rest
    .split('\n')
    .filter((line) => line.length <= 500 && STACK_FRAME.test(line))
    .slice(0, MAX_STACK_FRAMES);
};

class SafeLogFormatter extends LogFormatter {
  // Powertools の既定の formatter は export されていないため、同じ項目をここで組み立てる
  formatAttributes(attributes: UnformattedAttributes, additional: LogAttributes): LogItem {
    const context = attributes.lambdaContext;
    return new LogItem({
      attributes: {
        level: attributes.logLevel,
        message: attributes.message,
        timestamp: this.formatTimestamp(attributes.timestamp),
        service: attributes.serviceName,
        cold_start: context?.coldStart,
        function_arn: context?.invokedFunctionArn,
        function_memory_size: context?.memoryLimitInMB,
        function_name: context?.functionName,
        function_request_id: context?.awsRequestId,
        sampling_rate: attributes.sampleRateValue,
        xray_trace_id: attributes.xRayTraceId,
      },
    }).addAttributes(additional);
  }

  // message と独自の property は、入力や item の中身を含みうるので出さない
  override formatError(error: Error): LogAttributes {
    return this.#format(error, new Set());
  }

  #format(error: Error, seen: Set<Error>): LogAttributes {
    seen.add(error);
    const { $metadata, Code, code } = error as Error & {
      $metadata?: { httpStatusCode?: number; requestId?: string };
      Code?: unknown;
      code?: unknown;
    };
    const stack = stackFrames(error.stack, error.message);
    const errorCode = Code ?? code;
    const cause = error.cause;
    return {
      name: error.name,
      message: error instanceof SafeError ? error.message : undefined,
      location: this.getCodeLocation(stack.join('\n')),
      stack,
      code: typeof errorCode === 'string' && ERROR_CODE.test(errorCode) ? errorCode : undefined,
      httpStatusCode: $metadata?.httpStatusCode,
      awsRequestId: $metadata?.requestId,
      cause:
        cause instanceof Error && !seen.has(cause) && seen.size < MAX_CAUSE_DEPTH
          ? this.#format(cause, seen)
          : undefined,
    };
  }
}

class SafeLogger extends Logger {
  // logger.error(error) の形だと、既定では error.message が log の message になる
  protected override createAndPopulateLogItem(
    logLevel: number,
    input: LogItemMessage,
    extraInput: LogItemExtraInput,
  ): LogItem {
    if (!((input as unknown) instanceof Error)) {
      return super.createAndPopulateLogItem(logLevel, input, extraInput);
    }
    return super.createAndPopulateLogItem(logLevel, 'Error', [
      { error: input },
      ...extraInput,
    ] as LogItemExtraInput);
  }

  // toJSON を持つ例外は replacer に届く前に変換されるので、元の値を formatter に渡す
  protected override getJsonReplacer(): (key: string, value: unknown) => void {
    const replacer = super.getJsonReplacer();
    return function (this: Record<string, unknown>, key: string, value: unknown) {
      const original = this[key];
      return replacer.call(this, key, original instanceof Error ? original : value);
    };
  }

  protected override createLogger(options?: ConstructorOptions): Logger {
    return new SafeLogger(options);
  }
}

/** 秘密情報、本文、例外の message を出さない Logger を作る。 */
export const createLogger = (serviceName: string): Logger =>
  new SafeLogger({
    serviceName,
    logFormatter: new SafeLogFormatter(),
    jsonReplacerFn: redactEntry,
  });
