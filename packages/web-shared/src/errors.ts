/** message をそのまま画面に出してよいエラー。 */
export class UserFacingError extends Error {}

export class ApiError extends UserFacingError {
  readonly status?: number;
  readonly requestId?: string;

  constructor(message: string, status?: number, requestId?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.requestId = requestId;
  }
}

export const SESSION_EXPIRED_MESSAGE =
  'ログインの有効期限が切れました。もう一度ログインしてください';
