import { useInfiniteQuery } from '@tanstack/react-query';
import { ErrorMessage, PageHeading } from '@self-healing-bbs/web-shared';
import { Link, useLocation } from 'react-router';
import { DateTime, uniqueById } from './posts';
import { useBbsApi } from './use-bbs-api';

export const ThreadList = () => {
  const api = useBbsApi();
  const location = useLocation();
  const deletedThreadId = (location.state as { deletedThreadId?: string } | null)?.deletedThreadId;
  const query = useInfiniteQuery({
    queryKey: ['threads'],
    queryFn: ({ pageParam, signal }) => api.listThreads(pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
  // 一覧への反映は遅れるので、削除したスレッドは画面側でも除く
  const threads =
    query.data &&
    uniqueById(query.data.pages.flatMap((page) => page.threads)).filter(
      (thread) => thread.id !== deletedThreadId,
    );

  return (
    <>
      <PageHeading title="スレッド一覧" />
      {deletedThreadId && <p role="status">スレッドを削除しました</p>}
      <p>
        <Link to="/threads/new">スレッドを作成</Link>
      </p>
      {threads?.length === 0 && !query.hasNextPage && <p>スレッドはまだありません</p>}
      {threads && (
        <ul>
          {threads.map((thread) => (
            <li key={thread.id}>
              <Link to={`/threads/${encodeURIComponent(thread.id)}`}>{thread.title}</Link>
              <div className="meta">
                {thread.authorName} / 更新 <DateTime value={thread.updatedAt} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {query.isFetching && <p role="status">読み込み中です</p>}
      {query.isError && !query.isFetching && (
        <ErrorMessage
          error={query.error}
          onRetry={() =>
            void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())
          }
        />
      )}
      {query.hasNextPage && (
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
        >
          続きを読み込む
        </button>
      )}
    </>
  );
};
