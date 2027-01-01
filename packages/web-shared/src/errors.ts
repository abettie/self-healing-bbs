/** message をそのまま画面に出してよいエラー。 */
export class UserFacingError extends Error {}

export class ApiError extends UserFacingError {
  readonly status?: number;
  readonly requestId?: string;
  /** API が返した error.code */
  readonly code?: string;

  constructor(message: string, status?: number, requestId?: string, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.requestId = requestId;
    this.code = code;
  }
}

export const SESSION_EXPIRED_MESSAGE =
  'ログインの有効期限が切れました。もう一度ログインしてください';
