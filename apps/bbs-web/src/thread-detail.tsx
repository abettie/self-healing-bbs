import {
  DateTime,
  ErrorMessage,
  ignoreNotFound,
  PageHeading,
  QueryStatus,
  ReplyItem,
  useAsyncAction,
  useBbsApi,
  useThread,
} from '@self-healing-bbs/web-shared';
import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { useNavigate } from 'react-router';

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
  const [done, setDone] = useState<'replied' | 'reply-deleted'>();
  const removal = useAsyncAction();
  const { query, thread, replies, reload, discard } = useThread(threadId);

  const removeThread = () => {
    if (!window.confirm('このスレッドと、すべての返信を削除しますか？')) return;
    void removal.run(async (isMounted) => {
      await api.deleteThread(threadId).catch(ignoreNotFound);
      if (isMounted()) await navigate('/', { state: { deletedThreadId: threadId } });
      discard();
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
                confirmMessage={`${reply.authorName} の返信を削除しますか？`}
                onDeleted={() => {
                  setDone('reply-deleted');
                  return reload();
                }}
              />
            ))}
          </ol>
        </>
      )}
      <QueryStatus query={query} />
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
