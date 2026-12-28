import { ApiError, UserFacingError } from './errors';

interface Props {
  error: unknown;
  onRetry?: () => void;
}

export const ErrorMessage = ({ error, onRetry }: Props) => (
  <div role="alert" className="error">
    <p>{error instanceof UserFacingError ? error.message : '処理に失敗しました'}</p>
    {error instanceof ApiError && error.requestId && <p>エラー ID: {error.requestId}</p>}
    {onRetry && (
      <button type="button" onClick={onRetry}>
        再試行
      </button>
    )}
  </div>
);
