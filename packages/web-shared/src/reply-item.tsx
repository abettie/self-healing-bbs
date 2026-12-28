import type { Reply } from './bbs-api';
import { ErrorMessage } from './error-message';
import { DateTime, ignoreNotFound } from './posts';
import { useAsyncAction } from './use-async-action';
import { useBbsApi } from './use-bbs-api';

interface Props {
  threadId: string;
  reply: Reply;
  confirmMessage: string;
  onDeleted: () => Promise<void>;
}

export const ReplyItem = ({ threadId, reply, confirmMessage, onDeleted }: Props) => {
  const api = useBbsApi();
  const { run, pending, error } = useAsyncAction();

  const remove = () => {
    if (!window.confirm(confirmMessage)) return;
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
