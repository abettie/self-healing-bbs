import type { ReactNode } from 'react';
import { ApiError, UserFacingError } from './errors';

interface Props {
  error: unknown;
  onRetry?: () => void;
  /** エラーと一緒に読み上げる補足。 */
  children?: ReactNode;
}

export const ErrorMessage = ({ error, onRetry, children }: Props) => (
  <div role="alert" className="error">
    <p>{error instanceof UserFacingError ? error.message : '処理に失敗しました'}</p>
    {error instanceof ApiError && error.requestId && <p>エラー ID: {error.requestId}</p>}
    {children}
    {onRetry && (
      <button type="button" onClick={onRetry}>
        再試行
      </button>
    )}
  </div>
);
