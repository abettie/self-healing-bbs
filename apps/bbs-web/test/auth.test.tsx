import { screen, waitFor } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { authError, authModule, PASSWORD, session } from './fake-auth';
import { CONFIG, server } from './server';
import {
  button,
  expectNoViolations,
  heading,
  open,
  openSignedIn,
  summary,
  useThreads,
} from './support';

const login = async (user: UserEvent, email = 'user01@example.com') => {
  await heading('ログイン');
  await user.type(screen.getByLabelText('メールアドレス'), email);
  await user.type(screen.getByLabelText('パスワード'), PASSWORD);
  await user.click(button('ログイン'));
};

const newPasswordRequired = () =>
  authModule.signIn.mockResolvedValue({
    isSignedIn: false,
    nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
  });

const setPassword = async (user: UserEvent, password: string, confirmation = password) => {
  await user.type(screen.getByLabelText('新しいパスワード'), password);
  await user.type(screen.getByLabelText('新しいパスワード（確認）'), confirmation);
  await user.click(button('設定してログイン'));
};

describe('ログイン', () => {
  test('成功すると、開こうとした画面を表示する', async () => {
    const { user } = open('/threads/new');

    await login(user);

    await heading('スレッドの作成');
    expect(screen.getByText('user01')).toBeDefined();
    expect(authModule.signIn).toHaveBeenCalledExactlyOnceWith({
      username: 'user01@example.com',
      password: PASSWORD,
    });
  });

  test('画面に label と autocomplete があり、accessibility の違反がない', async () => {
    open();
    await heading('ログイン');

    expect(screen.getByLabelText('メールアドレス').getAttribute('autocomplete')).toBe('username');
    expect(screen.getByLabelText('パスワード').getAttribute('autocomplete')).toBe(
      'current-password',
    );
    expect(button('ログイン').closest('form')?.method).toBe('post');
    expect(document.title).toBe('ログイン | 掲示板');
    expect(document.activeElement?.textContent).toBe('ログイン');
    await expectNoViolations();
  });

  test.each([
    ['NotAuthorizedException', 'メールアドレスまたはパスワードが違います'],
    ['UserNotFoundException', 'メールアドレスまたはパスワードが違います'],
    ['PasswordResetRequiredException', '管理者に連絡してください'],
    ['TooManyRequestsException', '時間をおいて'],
    ['LimitExceededException', '時間をおいて'],
    ['NetworkError', '通信できません'],
    ['SomethingException', 'ログインできません'],
  ])('%s は日本語で表示し、入力を残す', async (name, message) => {
    authModule.signIn.mockRejectedValue(authError(name));
    const { user } = open();

    await login(user);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).not.toContain('English');
    expect(screen.getByLabelText<HTMLInputElement>('パスワード').value).toBe(PASSWORD);
  });

  test.each([
    ['RESET_PASSWORD', '管理者に連絡してください'],
    ['CONFIRM_SIGN_IN_WITH_TOTP_CODE', 'ログインできません'],
  ])('次の手順が %s ならログインできない', async (signInStep, message) => {
    authModule.signIn.mockResolvedValue({ isSignedIn: false, nextStep: { signInStep } });
    const { user } = open();

    await login(user);

    expect((await screen.findByRole('alert')).textContent).toContain(message);
  });

  test('ログイン済みの扱いなら、一度ログアウトしてやり直す', async () => {
    useThreads();
    authModule.signIn.mockRejectedValueOnce(authError('UserAlreadyAuthenticatedException'));
    const { user } = open();

    await login(user);

    await heading('スレッド一覧');
    expect(authModule.signOut).toHaveBeenCalledOnce();
    expect(authModule.signIn).toHaveBeenCalledTimes(2);
  });

  test('送信中は無効にし、連打しても 1 回だけ送る', async () => {
    authModule.signIn.mockReturnValue(new Promise(() => {}));
    const { user } = open();

    await login(user);
    await user.click(button('ログイン'));

    expect(button('ログイン')).toHaveProperty('disabled', true);
    expect(authModule.signIn).toHaveBeenCalledOnce();
  });
});

describe('初回のパスワード変更', () => {
  test('新しいパスワードを設定してログインする', async () => {
    useThreads();
    newPasswordRequired();
    const { user } = open();
    await login(user);
    await heading('新しいパスワードの設定');

    const email = screen.getByLabelText<HTMLInputElement>('メールアドレス');
    expect([email.value, email.readOnly]).toEqual(['user01@example.com', true]);
    const input = screen.getByLabelText('新しいパスワード');
    expect(input.getAttribute('autocomplete')).toBe('new-password');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toContain(
      '12 文字以上',
    );
    await expectNoViolations();

    await setPassword(user, PASSWORD);

    await heading('スレッド一覧');
    expect(authModule.confirmSignIn).toHaveBeenCalledExactlyOnceWith({
      challengeResponse: PASSWORD,
    });
  });

  test('確認欄が一致しなければ送らない', async () => {
    newPasswordRequired();
    const { user } = open();
    await login(user);
    await heading('新しいパスワードの設定');

    await setPassword(user, PASSWORD, 'different');

    expect((await screen.findByRole('alert')).textContent).toContain('一致しません');
    expect(authModule.confirmSignIn).not.toHaveBeenCalled();
  });

  test.each([
    ['InvalidPasswordException', '英大文字'],
    ['NotAuthorizedException', '手続きの有効期限が切れました'],
  ])('%s を表示し、最初からやり直せる', async (name, message) => {
    newPasswordRequired();
    authModule.confirmSignIn.mockRejectedValue(authError(name));
    const { user } = open();
    await login(user);
    await heading('新しいパスワードの設定');

    await setPassword(user, PASSWORD);

    expect((await screen.findByRole('alert')).textContent).toContain(message);
    await user.click(button('最初からやり直す'));
    await heading('ログイン');
  });
});

describe('起動とログアウト', () => {
  test('token があれば、再読み込みしてもログインしたままになる', async () => {
    useThreads(summary(1));

    openSignedIn();

    await heading('スレッド一覧');
    expect(authModule.signIn).not.toHaveBeenCalled();
  });

  test('ログアウトすると token を消して / に戻り、cache を残さない', async () => {
    let requests = 0;
    server.use(
      http.get('*/api/threads', () => {
        requests += 1;
        return requests === 1
          ? HttpResponse.json({ threads: [summary(1)], nextCursor: null })
          : new Promise<never>(() => {});
      }),
    );
    const { user } = openSignedIn();
    await screen.findByRole('link', { name: '題名1' });

    await user.click(button('ログアウト'));

    await heading('ログイン');
    expect(session.tokens).toBeUndefined();
    expect(window.location.pathname).toBe('/');
    expect(screen.queryByRole('status')).toBeNull();

    await login(user);
    await heading('スレッド一覧');
    expect(screen.queryByRole('link', { name: '題名1' })).toBeNull();
  });

  test.each([
    ['取得できない', () => new HttpResponse(null, { status: 404 })],
    ['HTML が返る', () => HttpResponse.html('<!doctype html>')],
    ['値がない', () => HttpResponse.json({ userPoolId: CONFIG.userPoolId })],
    ['形が違う', () => HttpResponse.json({ ...CONFIG, userPoolId: 'wrong' })],
  ])('config.json が%sなら起動エラーにし、再試行できる', async (_, respond) => {
    let broken = true;
    server.use(http.get('*/config.json', () => (broken ? respond() : HttpResponse.json(CONFIG))));
    const { user } = open();
    await heading('起動できません');
    expect(screen.getByRole('alert').textContent).toContain('設定の読み込みに失敗しました');
    await expectNoViolations();

    broken = false;
    await user.click(button('再試行'));

    await heading('ログイン');
  });

  test('認証の通信に失敗したら起動エラーにする', async () => {
    authModule.fetchAuthSession.mockRejectedValue(authError('NetworkError'));

    open();

    await heading('起動できません');
  });

  test('password と token を console に出さない', async () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
    const spies = methods.map((method) => vi.spyOn(console, method));
    authModule.signIn.mockRejectedValueOnce(authError('NotAuthorizedException'));
    server.use(http.get('*/api/threads', () => new HttpResponse(null, { status: 500 })));
    const { user } = open();
    await login(user);
    await screen.findByRole('alert');
    await user.click(button('ログイン'));
    await heading('スレッド一覧');
    await screen.findByRole('alert');
    await user.click(button('ログアウト'));
    await heading('ログイン');

    await waitFor(() => expect(session.tokens).toBeUndefined());
    const output = JSON.stringify(spies.map((spy) => spy.mock.calls));
    expect(output).not.toContain(PASSWORD);
    expect(output).not.toContain('access-token');
  });
});
