import {
  ApiError,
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
import type { Thread } from '@self-healing-bbs/web-shared';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { replyConfirmMessage, threadConfirmMessage } from './confirm-messages';

// 500 番台と通信の失敗では、API が削除の途中で止まっていることがある
const mayBeInterrupted = (error: unknown) =>
  error instanceof ApiError && (error.status === undefined || error.status >= 500);

export const ThreadDetail = ({ threadId }: { threadId: string }) => {
  const api = useBbsApi();
  const navigate = useNavigate();
  const [replyDeleted, setReplyDeleted] = useState(false);
  const removal = useAsyncAction();
  const { query, thread, replies, reload, discard } = useThread(threadId);

  const removeThread = (target: Thread) => {
    if (!window.confirm(threadConfirmMessage(target))) return;
    void removal.run(async (isMounted) => {
      await api.deleteThread(threadId).catch(ignoreNotFound);
      if (isMounted()) await navigate('/threads', { state: { deletedThreadId: threadId } });
      discard();
    });
  };

  return (
    <>
      {/* 題名を取得できたら、見出しを作り直して focus を移す */}
      <PageHeading key={thread ? 'loaded' : 'loading'} title={thread?.title ?? 'スレッド'} />
      <p>
        <Link to="/threads">投稿の一覧に戻る</Link>
      </p>
      {thread && (
        <>
          <div className="meta">
            {thread.authorName} / <DateTime value={thread.createdAt} />
          </div>
          <p className="text">{thread.body}</p>
          {removal.error !== null && (
            <ErrorMessage error={removal.error}>
              {mayBeInterrupted(removal.error) && (
                <p>
                  削除が途中で止まっている可能性があります。もう一度「スレッドを削除」を押すと、続きから削除します
                </p>
              )}
            </ErrorMessage>
          )}
          {thread.canDelete && (
            <button type="button" disabled={removal.pending} onClick={() => removeThread(thread)}>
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
                confirmMessage={replyConfirmMessage(reply)}
                onDeleted={() => {
                  setReplyDeleted(true);
                  return reload();
                }}
              />
            ))}
          </ol>
        </>
      )}
      <QueryStatus query={query} />
      {replyDeleted && <p role="status">返信を削除しました</p>}
    </>
  );
};
