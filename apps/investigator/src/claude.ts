import Anthropic from '@anthropic-ai/sdk';
import { SafeError } from '@self-healing-bbs/shared';

export type MessageRequest = Anthropic.MessageCreateParamsNonStreaming;
export type CountRequest = Anthropic.MessageCountTokensParams;
export type Message = Anthropic.Message;

export interface CallOptions {
  signal: AbortSignal;
  timeout: number;
}

export type ApiFailureReason =
  'API_AUTHENTICATION' | 'API_BILLING' | 'API_BAD_REQUEST' | 'API_RATE_LIMITED' | 'API_UNAVAILABLE';

interface ClaudeErrorDetail {
  errorName: string;
  status?: number;
  requestId?: string;
  retryAfterMs?: number;
  failureReason: ApiFailureReason;
  /** 課金された可能性があるか */
  billable: 'NONE' | 'UNKNOWN';
  retryable: boolean;
}

/** SDK の例外は要求の情報を含みうるので、安全な項目だけを写す。cause も付けない */
export class ClaudeError extends SafeError {
  readonly errorName: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly failureReason: ApiFailureReason;
  readonly billable: 'NONE' | 'UNKNOWN';
  readonly retryable: boolean;

  constructor(detail: ClaudeErrorDetail) {
    super('Claude API call failed');
    this.errorName = detail.errorName;
    this.status = detail.status;
    this.requestId = detail.requestId;
    this.retryAfterMs = detail.retryAfterMs;
    this.failureReason = detail.failureReason;
    this.billable = detail.billable;
    this.retryable = detail.retryable;
  }
}

const retryAfterMs = (headers: Headers | undefined): number | undefined => {
  const value = headers?.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
};

type Classification = Pick<ClaudeErrorDetail, 'failureReason' | 'billable' | 'retryable'>;

const classify = (status: number | undefined): Classification => {
  const unavailable = { failureReason: 'API_UNAVAILABLE', retryable: true } as const;
  // status がないのは、接続の失敗、timeout、中断、応答を読めなかった場合
  if (status === undefined) return { ...unavailable, billable: 'UNKNOWN' };
  if (status === 529 || status === 409) return { ...unavailable, billable: 'NONE' };
  if (status === 408 || status >= 500) return { ...unavailable, billable: 'UNKNOWN' };
  if (status === 429) {
    return { failureReason: 'API_RATE_LIMITED', billable: 'NONE', retryable: true };
  }
  const failureReason =
    status === 401 || status === 403
      ? 'API_AUTHENTICATION'
      : status === 402
        ? 'API_BILLING'
        : 'API_BAD_REQUEST';
  return { failureReason, billable: 'NONE', retryable: false };
};

const toClaudeError = (error: unknown): ClaudeError => {
  // instanceof だけだと、型の引数が any になる
  const api = error instanceof Anthropic.APIError ? (error as Anthropic.APIError) : undefined;
  const status = typeof api?.status === 'number' ? api.status : undefined;
  return new ClaudeError({
    errorName: error instanceof Error ? error.constructor.name : 'UnknownError',
    status,
    requestId: api?.requestID ?? undefined,
    retryAfterMs: retryAfterMs(api?.headers),
    ...classify(status),
  });
};

export const createClaude = ({
  apiKey,
  fetch,
}: {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}) => {
  const client = new Anthropic({
    apiKey,
    // 環境変数の token や接続先を使わない
    authToken: null,
    baseURL: 'https://api.anthropic.com',
    // 自動の再試行は費用を数えられない
    maxRetries: 0,
    // 要求の本文を log に残さない
    logLevel: 'off',
    fetch,
  });
  const safely = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw toClaudeError(error);
    }
  };

  return {
    async countTokens(request: CountRequest, options: CallOptions): Promise<number> {
      const { input_tokens } = await safely(() => client.messages.countTokens(request, options));
      return input_tokens;
    },
    createMessage(request: MessageRequest, options: CallOptions): Promise<Message> {
      return safely(() => client.messages.create(request, options));
    },
  };
};

export type Claude = ReturnType<typeof createClaude>;
