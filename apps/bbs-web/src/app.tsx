import { QueryClientProvider } from '@tanstack/react-query';
import {
  AuthProvider,
  createQueryClient,
  PageHeading,
  useAuth,
} from '@self-healing-bbs/web-shared';
import { useState } from 'react';
import { BrowserRouter, Link, Route, Routes, useParams } from 'react-router';
import { ThreadDetail } from './thread-detail';
import { ThreadList } from './thread-list';
import { ThreadNew } from './thread-new';

const ThreadDetailRoute = () => {
  const { threadId = '' } = useParams();
  // 別のスレッドに移ったら、入力と通知を引き継がない
  return <ThreadDetail key={threadId} threadId={threadId} />;
};

const SignedInApp = () => {
  const { username, signOut } = useAuth();
  // ログアウトすると unmount されるので、cache も残らない
  const [queryClient] = useState(createQueryClient);

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <header>
          <Link to="/">掲示板</Link>
          <span>{username}</span>
          <button type="button" onClick={() => void signOut()}>
            ログアウト
          </button>
        </header>
        <main>
          <Routes>
            <Route path="/" element={<ThreadList />} />
            <Route path="/threads/new" element={<ThreadNew />} />
            <Route path="/threads/:threadId" element={<ThreadDetailRoute />} />
            <Route path="*" element={<PageHeading title="ページが見つかりません" />} />
          </Routes>
        </main>
      </BrowserRouter>
    </QueryClientProvider>
  );
};

export const App = () => (
  <AuthProvider appName="掲示板">
    <SignedInApp />
  </AuthProvider>
);
