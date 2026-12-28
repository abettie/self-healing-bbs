import { SafeError } from '@self-healing-bbs/shared';

export type Stage = 'credentials' | 'login' | 'list' | 'cleanup' | 'create' | 'detail' | 'delete';

export interface ProbeErrorDetail {
  status?: number | undefined;
  apiRequestId?: string | undefined;
  challengeName?: string | undefined;
  origin?: unknown;
}

/** 監視の失敗。reason には秘密情報、username、投稿の内容、URL の query を入れない。 */
export class ProbeError extends SafeError {
  readonly stage: Stage;
  readonly reason: string;
  readonly status: number | undefined;
  readonly apiRequestId: string | undefined;
  readonly challengeName: string | undefined;
  // Lambda の runtime が投げた例外を log に出すので、元の例外は外から見えない形で持つ
  readonly #origin: unknown;

  constructor(stage: Stage, reason: string, detail: ProbeErrorDetail = {}) {
    super(`Probe failed at ${stage}: ${reason}`);
    this.stage = stage;
    this.reason = reason;
    this.status = detail.status;
    this.apiRequestId = detail.apiRequestId;
    this.challengeName = detail.challengeName;
    this.#origin = detail.origin;
  }

  get origin(): unknown {
    return this.#origin;
  }
}

const EXCEPTION_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// message には入力の値が入りうるので、例外の name だけを使う
const reasonOf = (error: unknown): string => {
  if (!(error instanceof Error)) return 'unknown error';
  // Powertools は SDK の例外を包むので、中の name を使う
  const source =
    error.name === 'GetParameterError' && error.cause instanceof Error ? error.cause : error;
  return EXCEPTION_NAME.test(source.name) ? source.name : 'unknown error';
};

export const toProbeError = (stage: Stage, error: unknown): ProbeError =>
  error instanceof ProbeError ? error : new ProbeError(stage, reasonOf(error), { origin: error });
