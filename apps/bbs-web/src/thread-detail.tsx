import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, ErrorMessage, PageHeading, useAsyncAction } from '@self-healing-bbs/web-shared';
import type { Reply } from '@self-healing-bbs/web-shared';
import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { useNavigate } from 'react-router';
import { DateTime, uniqueById } from './posts';
import { useBbsApi } from './use-bbs-api';

// 404 は既に消えているので、成功と同じに扱う
const ignoreNotFound = (error: unknown) => {
  if (!(error instanceof ApiError && error.status === 404)) throw error;
};

interface ReplyItemProps {
  threadId: string;
  reply: Reply;
  onDeleted: () => Promise<void>;
}

const ReplyItem = ({ threadId, reply, onDeleted }: ReplyItemProps) => {
  const api = useBbsApi();
  const { run, pending, error } = useAsyncAction();

  const remove = () => {
    if (!window.confirm(`${reply.authorName} の返信を削除しますか？`)) return;
    void run(async () => {
      await api.deleteReply(threadId, reply.id).catch(ignoreNotFound);
      await onDeleted();
    });
  };

  return (
    <li>
      <div className="meta">
        {reply.authorName} / <DateTime value={reply.createdAt} />
      </div>
      <p className="text">{reply.body}</p>
      {error !== null && <ErrorMessage error={error} />}
      {reply.canDelete && (
        <button
          type="button"
          aria-label={`${reply.authorName} の返信を削除`}
          disabled={pending}
          onClick={remove}
        >
          削除
        </button>
      )}
    </li>
  );
};

const ReplyForm = ({ threadId, onPosted }: { threadId: string; onPosted: () => void }) => {
  const api = useBbsApi();
  const [body, setBody] = useState('');
  const { run, pending, error } = useAsyncAction();

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    void run(async () => {
      await api.createReply(threadId, { body });
      setBody('');
      onPosted();
    });
  };

  return (
    <form method="post" onSubmit={submit}>
      {error !== null && <ErrorMessage error={error} />}
      <label>
        返信の本文
        <textarea value={body} readOnly={pending} onChange={(e) => setBody(e.target.value)} />
      </label>
      <button type="submit" disabled={pending}>
        返信する
      </button>
    </form>
  );
};

export const ThreadDetail = ({ threadId }: { threadId: string }) => {
  const api = useBbsApi();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [done, setDone] = useState<'replied' | 'reply-deleted'>();
  const removal = useAsyncAction();
  const queryKey = ['thread', threadId];
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => api.getThread(threadId, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
  const thread = query.data?.pages[0]?.thread;
  const replies = uniqueById(query.data?.pages.flatMap((page) => page.replies) ?? []);
  // 読み込み済みの範囲を取り直す。失敗は query のエラーになり、投稿や削除の失敗にはしない
  const reload = () => queryClient.invalidateQueries({ queryKey });

  const removeThread = () => {
    if (!window.confirm('このスレッドと、すべての返信を削除しますか？')) return;
    void removal.run(async (isMounted) => {
      await api.deleteThread(threadId).catch(ignoreNotFound);
      if (isMounted()) await navigate('/', { state: { deletedThreadId: threadId } });
      queryClient.removeQueries({ queryKey });
    });
  };

  return (
    <>
      {/* 題名を取得できたら、見出しを作り直して focus を移す */}
      <PageHeading key={thread ? 'loaded' : 'loading'} title={thread?.title ?? 'スレッド'} />
      {thread && (
        <>
          <div className="meta">
            {thread.authorName} / <DateTime value={thread.createdAt} />
          </div>
          <p className="text">{thread.body}</p>
          {removal.error !== null && <ErrorMessage error={removal.error} />}
          {thread.canDelete && (
            <button type="button" disabled={removal.pending} onClick={removeThread}>
              スレッドを削除
            </button>
          )}
          <h2>返信</h2>
          {replies.length === 0 && !query.hasNextPage && <p>返信はまだありません</p>}
          <ol>
            {replies.map((reply) => (
              <ReplyItem
                key={reply.id}
                threadId={threadId}
                reply={reply}
                onDeleted={() => {
                  setDone('reply-deleted');
                  return reload();
                }}
              />
            ))}
          </ol>
        </>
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
      {thread && (
        <>
          {done === 'reply-deleted' && <p role="status">返信を削除しました</p>}
          {done === 'replied' && (
            <p role="status">
              返信を投稿しました
              {query.hasNextPage && '。新しい返信は「続きを読み込む」で表示されます'}
            </p>
          )}
          <ReplyForm
            threadId={threadId}
            onPosted={() => {
              setDone('replied');
              void reload();
            }}
          />
        </>
      )}
    </>
  );
};
