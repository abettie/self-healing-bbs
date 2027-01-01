import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { clearSession, configureAuth, getSession } from './auth';
import type { Session, SignInResult } from './auth';
import { loadConfig } from './config';
import { ErrorMessage } from './error-message';
import { SESSION_EXPIRED_MESSAGE, UserFacingError } from './errors';
import { LoginScreen, NewPasswordScreen } from './login-screens';
import { AppNameContext, PageHeading } from './page-heading';
import { createRequest } from './request';
import type { ApiRequest, RequestOptions } from './request';

interface Auth {
  username: string;
  signOut: () => Promise<void>;
  request: ApiRequest;
}

type State =
  | { status: 'boot' | 'boot-error' | 'signing-out' }
  | { status: 'login'; notice?: string }
  | { status: 'new-password'; email: string }
  | { status: 'signed-in'; username: string };

const NOT_ADMIN_MESSAGE =
  'このアカウントには管理者の権限がありません。管理者のアカウントでログインしてください';

const AuthContext = createContext<Auth | null>(null);

export const useAuth = (): Auth => {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('AuthProvider の内側で使ってください');
  return auth;
};

interface Props {
  appName: string;
  /** 管理者だけがログインできるようにする。 */
  adminOnly?: boolean;
  children: ReactNode;
}

export const AuthProvider = ({ appName, adminOnly = false, children }: Props) => {
  const [state, setState] = useState<State>({ status: 'boot' });
  const [attempt, setAttempt] = useState(0);
  // 同時に何度呼ばれても、ログアウトの処理は 1 回にする
  const signedIn = useRef(false);

  const leave = useCallback(async (notice?: string) => {
    if (!signedIn.current) return;
    signedIn.current = false;
    setState({ status: 'signing-out' });
    // 消し終わる前にログインすると、新しい token まで消えるので待つ
    await clearSession().catch(() => undefined);
    setState({ status: 'login', notice });
  }, []);

  const enter = useCallback(
    ({ username, isAdmin }: Pick<Session, 'username' | 'isAdmin'>) => {
      signedIn.current = true;
      // 再読み込みやログインし直しの後に、削除の通知（history.state）を出し直さない
      window.history.replaceState(null, '');
      // children を一度も描画せずに、token を消す
      if (adminOnly && !isAdmin) void leave(NOT_ADMIN_MESSAGE);
      else setState({ status: 'signed-in', username });
    },
    [adminOnly, leave],
  );

  const signOut = useCallback(() => {
    window.history.replaceState(null, '', '/');
    return leave();
  }, [leave]);

  const request = useCallback(
    <T,>(path: string, options?: RequestOptions) =>
      createRequest({
        getSession,
        onSessionExpired: () => void leave(SESSION_EXPIRED_MESSAGE),
      })<T>(path, options),
    [leave],
  );

  useEffect(() => {
    let stale = false;
    const boot = async () => {
      configureAuth(await loadConfig());
      return getSession();
    };
    boot().then(
      (session) => {
        if (stale) return;
        if (session) enter(session);
        else setState({ status: 'login' });
      },
      () => {
        if (!stale) setState({ status: 'boot-error' });
      },
    );
    return () => {
      stale = true;
    };
  }, [attempt, enter]);

  const onResult = (result: SignInResult, email: string) => {
    if (result.status === 'done') enter(result);
    else setState({ status: 'new-password', email });
  };

  const retry = () => {
    setState({ status: 'boot' });
    setAttempt((n) => n + 1);
  };

  const screen = () => {
    switch (state.status) {
      case 'boot':
        return <p role="status">読み込み中です</p>;
      case 'signing-out':
        return <p role="status">ログアウトしています</p>;
      case 'boot-error':
        return (
          <main>
            <PageHeading title="起動できません" />
            <ErrorMessage
              error={
                new UserFacingError(
                  '設定の読み込みに失敗しました。通信の状態を確認して、再試行してください',
                )
              }
              onRetry={retry}
            />
          </main>
        );
      case 'login':
        return <LoginScreen notice={state.notice} onResult={onResult} />;
      case 'new-password':
        return (
          <NewPasswordScreen
            email={state.email}
            onResult={(result) => onResult(result, state.email)}
            onRestart={() => setState({ status: 'login' })}
          />
        );
      case 'signed-in':
        return (
          <AuthContext value={{ username: state.username, signOut, request }}>
            {children}
          </AuthContext>
        );
    }
  };

  return <AppNameContext value={appName}>{screen()}</AppNameContext>;
};
