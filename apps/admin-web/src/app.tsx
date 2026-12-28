import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import {
  AuthProvider,
  createQueryClient,
  PageHeading,
  useAuth,
} from '@self-healing-bbs/web-shared';
import { useState } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router';
import { ErrorBoundary } from './error-boundary';
import { ThreadDetail } from './thread-detail';
import { ThreadList } from './thread-list';

const ThreadDetailRoute = () => {
  const { threadId = '' } = useParams();
  // 別のスレッドに移ったら、通知を引き継がない
  return <ThreadDetail key={threadId} threadId={threadId} />;
};

const Screens = () => {
  const location = useLocation();
  const queryClient = useQueryClient();

  // 画面を移ると作り直して復帰する。描画できなかった応答は cache に残さない
  return (
    <ErrorBoundary key={location.key} onError={() => queryClient.removeQueries()}>
      <Routes>
        <Route path="/" element={<Navigate to="/threads" replace />} />
        <Route path="/threads" element={<ThreadList />} />
        <Route path="/threads/:threadId" element={<ThreadDetailRoute />} />
        <Route path="*" element={<PageHeading title="ページが見つかりません" />} />
      </Routes>
    </ErrorBoundary>
  );
};

const SignedInApp = () => {
  const { username, signOut } = useAuth();
  // ログアウトすると unmount されるので、cache も残らない
  const [queryClient] = useState(createQueryClient);

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <header>
          <Link to="/">掲示板 管理画面</Link>
          <nav aria-label="メニュー">
            <NavLink to="/threads">投稿管理</NavLink>
          </nav>
          <span>{username}</span>
          <button type="button" onClick={() => void signOut()}>
            ログアウト
          </button>
        </header>
        <main>
          <Screens />
        </main>
      </BrowserRouter>
    </QueryClientProvider>
  );
};

export const App = () => (
  <AuthProvider appName="掲示板 管理画面" adminOnly>
    <SignedInApp />
  </AuthProvider>
);
