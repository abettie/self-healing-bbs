import { FilterLogEventsCommand, type FilteredLogEvent } from '@aws-sdk/client-cloudwatch-logs';
import { z } from 'zod';
import { endTime, isoTime, timeRange } from './schema';
import { defineTool } from './tool';
import { isRecord, parseJson, pick } from './values';

const MAX_PAGES = 10;
const MAX_STACK_LINES = 10;
const MAX_CAUSE_DEPTH = 3;
const MAX_OMITTED_KEYS = 10;
const REQUEST_ID = /^[A-Za-z0-9=_+/-]{8,64}$/;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const STACK_LINE = /^\s+at /;

const APP_FIELDS = [
  'level',
  'timestamp',
  'service',
  'cold_start',
  'function_name',
  'function_request_id',
  'event',
  'apiRequestId',
  'method',
  'path',
  'status',
  'operation',
  'tableNames',
  'errorName',
  'httpStatusCode',
  'awsRequestId',
  'stage',
  'reason',
  'durationMs',
  'cleanedUp',
  'deleteFailed',
  'challengeName',
];
const ERROR_FIELDS = ['name', 'message', 'location', 'code', 'httpStatusCode'];
const METRIC_FIELDS = [
  'durationMs',
  'billedDurationMs',
  'memorySizeMB',
  'maxMemoryUsedMB',
  'initDurationMs',
];
const ACCESS_FIELDS = [
  'requestId',
  'requestTime',
  'httpMethod',
  'path',
  'routeKey',
  'status',
  'responseLatency',
  'integrationRequestId',
  'integrationStatus',
  'integrationLatency',
  'integrationError',
  'authorizerError',
  'error',
];

const stackLines = (stack: unknown): string[] | undefined =>
  Array.isArray(stack)
    ? stack
        .filter((line): line is string => typeof line === 'string' && STACK_LINE.test(line))
        .slice(0, MAX_STACK_LINES)
    : undefined;

const appError = (error: unknown, depth: number): Record<string, unknown> | undefined => {
  if (!isRecord(error)) return undefined;
  return {
    ...pick(error, ERROR_FIELDS),
    stack: Array.isArray(error.stack) ? error.stack.slice(0, MAX_STACK_LINES) : undefined,
    cause: depth < MAX_CAUSE_DEPTH ? appError(error.cause, depth + 1) : undefined,
  };
};

const appLog = (log: Record<string, unknown>) => {
  const known = new Set([...APP_FIELDS, 'message', 'error', 'input']);
  const omitted = Object.keys(log)
    .filter((key) => !known.has(key) && KEY_NAME.test(key))
    .slice(0, MAX_OMITTED_KEYS);
  return {
    ...pick(log, APP_FIELDS),
    message: typeof log.message === 'string' ? log.message : undefined,
    error: appError(log.error, 1),
    input: log.input,
    omittedKeys: omitted.length > 0 ? omitted : undefined,
  };
};

const platformLog = (type: string, record: Record<string, unknown>) => ({
  type,
  ...pick(record, ['requestId', 'status', 'errorType', 'initializationType', 'phase']),
  metrics: isRecord(record.metrics) ? pick(record.metrics, METRIC_FIELDS) : undefined,
});

// 例外の message は入力を含みうるので、コードの読み込みの失敗だけを残す。
// Runtime.UnhandledPromiseRejection などは reject の理由が入るので残さない
const LOAD_ERRORS = new Set([
  'Runtime.ImportModuleError',
  'Runtime.HandlerNotFound',
  'Runtime.UserCodeSyntaxError',
  'Runtime.MalformedHandlerName',
]);
const runtimeLog = (log: Record<string, unknown>) => {
  const error = isRecord(log.message) ? log.message : log;
  const errorType = typeof error.errorType === 'string' ? error.errorType : undefined;
  return {
    ...pick(log, ['level', 'requestId']),
    errorType,
    errorMessage:
      errorType && LOAD_ERRORS.has(errorType) && typeof error.errorMessage === 'string'
        ? error.errorMessage
        : undefined,
    stackTrace: stackLines(error.stackTrace),
    textLength: typeof log.message === 'string' ? log.message.length : undefined,
  };
};

const toEvent = (source: string, { timestamp, message = '' }: FilteredLogEvent) => {
  const time = timestamp === undefined ? undefined : new Date(timestamp).toISOString();
  const log = parseJson(message);
  if (!isRecord(log)) return { time, textLength: message.length };
  if (source === 'bbs_api_access') return { time, ...pick(log, ACCESS_FIELDS) };
  if (typeof log.service === 'string') return { time, ...appLog(log) };
  if (typeof log.type === 'string' && log.type.startsWith('platform.') && isRecord(log.record)) {
    return { time, ...platformLog(log.type, log.record) };
  }
  if (log.level !== undefined || log.errorType !== undefined) {
    return { time, ...runtimeLog(log) };
  }
  return { time, textLength: message.length };
};

const filterPattern = (source: string, filter: string, requestId: string | null) => {
  const access = source === 'bbs_api_access';
  if (filter === 'errors') {
    return access
      ? '{ ($.status = "4*") || ($.status = "5*") }'
      : '{ ($.level = "WARN") || ($.level = "ERROR") || ($.level = "FATAL") || ($.record.status = "error") || ($.record.status = "failure") || ($.record.status = "timeout") }';
  }
  if (filter === 'request') {
    return access
      ? `{ $.requestId = "${requestId}" }`
      : `{ ($.apiRequestId = "${requestId}") || ($.function_request_id = "${requestId}") || ($.requestId = "${requestId}") || ($.record.requestId = "${requestId}") }`;
  }
  return undefined;
};

export const searchLogs = defineTool({
  name: 'search_logs',
  description:
    'bbs-api、HTTP API の access log、外形監視 probe の log を期間を指定して検索します。例外の名前と位置、失敗した時刻、要求の流れを調べるときに使います。利用者の ID、console などに出した自由な文字列、未知の項目の値は返しません。期間は 14 日前まで、幅は 24 時間以内で、1 回に返すのは最大 20 件です。',
  schema: z
    .strictObject({
      source: z
        .enum(['bbs_api', 'bbs_api_access', 'probe'])
        .describe(
          'bbs_api は掲示板の API、bbs_api_access は HTTP API の access log、probe は外形監視',
        ),
      start_time: isoTime('期間の始め（ISO 8601 の UTC）'),
      end_time: endTime,
      filter: z
        .enum(['errors', 'all', 'request'])
        .describe(
          'errors は警告と失敗（access log は 4xx と 5xx）、request は要求の ID が一致する行',
        ),
      request_id: z
        .string()
        .regex(REQUEST_ID)
        .nullable()
        .describe('filter が request のときの要求の ID（8〜64 文字）。ほかは null'),
      order: z.enum(['oldest_first', 'newest_first']).describe('並び順'),
      limit: z.int().min(1).max(20).nullable().describe('件数（1〜20）。null は 10'),
    })
    .superRefine((input, context) => {
      if ((input.filter === 'request') !== (input.request_id !== null)) {
        context.addIssue({
          code: 'custom',
          path: ['request_id'],
          message: 'filter が request のときだけ指定してください',
        });
      }
    }),
  run: async (input, { clients, targets, now, signal }) => {
    const { start, end } = timeRange(input, now(), { maxAgeDays: 14, maxHours: 24 });
    const limit = input.limit ?? 10;
    const newest = input.order === 'newest_first';
    const found: FilteredLogEvent[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await clients.logs.send(
        new FilterLogEventsCommand({
          logGroupName: targets.logGroups[input.source],
          startTime: start,
          endTime: end,
          filterPattern: filterPattern(input.source, input.filter, input.request_id),
          limit: limit - found.length,
          startFromHead: !newest,
          nextToken: token,
        }),
        { abortSignal: signal },
      );
      found.push(...(page.events ?? []));
      token = page.nextToken;
      pages += 1;
    } while (token && found.length < limit && pages < MAX_PAGES);

    const direction = newest ? -1 : 1;
    const events = found
      .sort((a, b) => direction * ((a.timestamp ?? 0) - (b.timestamp ?? 0)))
      .slice(0, limit)
      .map((event) => toEvent(input.source, event));
    const notes = ['log は出力してから検索できるまでに少し時間がかかる'];
    if (token) notes.push('一致する行がほかにもある可能性がある');

    return {
      data: {},
      items: { key: 'events', values: events },
      notes,
      truncated: token !== undefined || found.length > limit,
    };
  },
});
