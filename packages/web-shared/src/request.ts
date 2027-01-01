import type { Session } from './auth';
import { ApiError, SESSION_EXPIRED_MESSAGE } from './errors';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

export type ApiRequest = <T>(path: string, options?: RequestOptions) => Promise<T>;

interface Dependencies {
  getSession: (options: { forceRefresh: boolean }) => Promise<Session | null>;
  onSessionExpired: () => void;
}

interface ErrorBody {
  error?: { code?: unknown; message?: unknown; requestId?: unknown };
}

const NETWORK_MESSAGE = '通信できません。ネットワークの接続を確認してください';
const UNSURE_MESSAGE =
  '通信できません。処理は完了している可能性があります。画面を確認してから、もう一度操作してください';
const SERVER_MESSAGE = 'サーバーでエラーが発生しました';

const STATUS_MESSAGES: Record<number, string> = {
  400: '入力内容を確認してください',
  403: 'この操作を行う権限がありません',
  404: '見つかりません。削除された可能性があります',
  409: 'ほかの変更と重なりました。最新の状態を確認してから、もう一度操作してください',
  429: '混み合っています。時間をおいてから、もう一度試してください',
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const responseError = (status: number, body: unknown): ApiError => {
  // HTTP API 自身のエラーは {"message"} の形なので、status で判断する
  const error = (body as ErrorBody | null | undefined)?.error;
  const apiMessage = status === 400 && typeof error?.message === 'string' ? error.message : '';
  return new ApiError(
    apiMessage || (STATUS_MESSAGES[status] ?? SERVER_MESSAGE),
    status,
    typeof error?.requestId === 'string' ? error.requestId : undefined,
    typeof error?.code === 'string' ? error.code : undefined,
  );
};

export const createRequest = ({ getSession, onSessionExpired }: Dependencies): ApiRequest => {
  const expired = (): ApiError => {
    onSessionExpired();
    return new ApiError(SESSION_EXPIRED_MESSAGE, 401);
  };

  const accessToken = async (forceRefresh: boolean): Promise<string> => {
    // 要求を送る前の失敗なので、処理が完了した可能性はない
    const session = await getSession({ forceRefresh }).catch(() => {
      throw new ApiError(NETWORK_MESSAGE);
    });
    if (!session) throw expired();
    return session.accessToken;
  };

  return async <T>(path: string, { method = 'GET', body, signal }: RequestOptions = {}) => {
    const networkError = (error: unknown) => {
      // 呼び出し側の中断は、そのまま返す
      if (signal?.aborted) return error;
      return new ApiError(method === 'GET' ? NETWORK_MESSAGE : UNSURE_MESSAGE);
    };

    const send = async (token: string): Promise<Response> => {
      const timeout = AbortSignal.timeout(20_000);
      try {
        return await fetch(path, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        throw networkError(error);
      }
    };

    let response = await send(await accessToken(false));
    // 401 は処理の前に拒否されているので、送り直しても重複しない
    if (response.status === 401) {
      response = await send(await accessToken(true));
      if (response.status === 401) throw expired();
    }
    if (response.status === 204) return undefined as T;

    const text = await response.text().catch((error: unknown) => {
      throw networkError(error);
    });
    const data = parseJson(text);
    if (!response.ok) throw responseError(response.status, data);
    if (data === undefined) throw new ApiError(SERVER_MESSAGE, response.status);
    return data as T;
  };
};
