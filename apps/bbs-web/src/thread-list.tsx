import { DateTime, PageHeading, QueryStatus, useThreads } from '@self-healing-bbs/web-shared';
import { Link, useLocation } from 'react-router';

export const ThreadList = () => {
  const location = useLocation();
  const deletedThreadId = (location.state as { deletedThreadId?: string } | null)?.deletedThreadId;
  const { query, threads: loaded } = useThreads();
  // 一覧への反映は遅れるので、削除したスレッドは画面側でも除く
  const threads = loaded?.filter((thread) => thread.id !== deletedThreadId);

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
      <QueryStatus query={query} />
    </>
  );
};
