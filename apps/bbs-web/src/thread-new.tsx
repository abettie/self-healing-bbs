import { ErrorMessage, PageHeading, useAsyncAction } from '@self-healing-bbs/web-shared';
import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { useNavigate } from 'react-router';
import { useBbsApi } from './use-bbs-api';

export const ThreadNew = () => {
  const api = useBbsApi();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const { run, pending, error } = useAsyncAction();

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    void run(async (isMounted) => {
      const { thread } = await api.createThread({ title, body });
      if (isMounted()) await navigate(`/threads/${encodeURIComponent(thread.id)}`);
    });
  };

  // 文字数の上限は API が判定し、message を表示する
  return (
    <>
      <PageHeading title="スレッドの作成" />
      {error !== null && <ErrorMessage error={error} />}
      <form method="post" onSubmit={submit}>
        <label>
          題名
          <input value={title} readOnly={pending} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          本文
          <textarea value={body} readOnly={pending} onChange={(e) => setBody(e.target.value)} />
        </label>
        <button type="submit" disabled={pending}>
          作成
        </button>
      </form>
    </>
  );
};
