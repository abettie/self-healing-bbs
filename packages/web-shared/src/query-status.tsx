import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import { ErrorMessage } from './error-message';

// 続きの読み込みがない useQuery の結果も渡せる
type Query = Pick<UseInfiniteQueryResult, 'isFetching' | 'isError' | 'error' | 'refetch'> &
  Partial<Pick<UseInfiniteQueryResult, 'isFetchNextPageError' | 'hasNextPage' | 'fetchNextPage'>>;

/** 読み込み中、エラーと再試行、続きの読み込み。 */
export const QueryStatus = ({ query }: { query: Query }) => (
  <>
    {query.isFetching && <p role="status">読み込み中です</p>}
    {query.isError && !query.isFetching && (
      <ErrorMessage
        error={query.error}
        onRetry={() =>
          void (query.isFetchNextPageError ? query.fetchNextPage?.() : query.refetch())
        }
      />
    )}
    {query.hasNextPage && (
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.fetchNextPage?.({ cancelRefetch: false })}
      >
        続きを読み込む
      </button>
    )}
  </>
);
