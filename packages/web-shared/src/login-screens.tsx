import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { PASSWORD_RULE, signInWithPassword, submitNewPassword } from './auth';
import type { SignInResult } from './auth';
import { ErrorMessage } from './error-message';
import { UserFacingError } from './errors';
import { PageHeading } from './page-heading';
import { useAsyncAction } from './use-async-action';

interface LoginProps {
  notice?: string;
  onResult: (result: SignInResult, email: string) => void;
}

export const LoginScreen = ({ notice, onResult }: LoginProps) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { run, pending, error } = useAsyncAction();

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    void run(async () => onResult(await signInWithPassword(email, password), email.trim()));
  };

  return (
    <main>
      <PageHeading title="ログイン" />
      {notice && <p role="status">{notice}</p>}
      {error !== null && <ErrorMessage error={error} />}
      {/* JavaScript の失敗で browser が送信しても、password を URL に載せない */}
      <form method="post" onSubmit={submit}>
        <label>
          メールアドレス
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          パスワード
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button type="submit" disabled={pending}>
          ログイン
        </button>
      </form>
    </main>
  );
};

interface NewPasswordProps {
  email: string;
  onResult: (result: SignInResult) => void;
  onRestart: () => void;
}

export const NewPasswordScreen = ({ email, onResult, onRestart }: NewPasswordProps) => {
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const { run, pending, error } = useAsyncAction();

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    void run(async () => {
      if (password !== confirmation) {
        throw new UserFacingError('確認のために入力したパスワードが一致しません');
      }
      onResult(await submitNewPassword(password));
    });
  };

  return (
    <main>
      <PageHeading title="新しいパスワードの設定" />
      <p id="password-rule">{PASSWORD_RULE}</p>
      {error !== null && <ErrorMessage error={error} />}
      <form method="post" onSubmit={submit}>
        {/* password manager が、どの account の password かを判断するための欄 */}
        <label>
          メールアドレス
          <input type="email" autoComplete="username" readOnly value={email} />
        </label>
        <label>
          新しいパスワード
          <input
            type="password"
            autoComplete="new-password"
            aria-describedby="password-rule"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label>
          新しいパスワード（確認）
          <input
            type="password"
            autoComplete="new-password"
            required
            value={confirmation}
            onChange={(e) => setConfirmation(e.target.value)}
          />
        </label>
        <button type="submit" disabled={pending}>
          設定してログイン
        </button>
      </form>
      <button type="button" disabled={pending} onClick={onRestart}>
        最初からやり直す
      </button>
    </main>
  );
};
