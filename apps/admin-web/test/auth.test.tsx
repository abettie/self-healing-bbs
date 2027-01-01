import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import {
  authModule,
  button,
  detailResponse,
  heading,
  listResponse,
  login,
  newPasswordRequired,
  open,
  openAdmin,
  PASSWORD,
  server,
  session,
  setPassword,
  signedIn,
  summary,
  THREAD_ID,
  useThreads,
} from './support';

const NOT_ADMIN = 'このアカウントには管理者の権限がありません';

/** API への要求の path を記録する。 */
const recordApiRequests = () => {
  const paths: string[] = [];
  server.use(
    http.all('*/api/*', ({ request }) => {
      paths.push(new URL(request.url).pathname);
      return new HttpResponse(null, { status: 503 });
    }),
  );
  return paths;
};

const expectRejected = async (requests: string[]) => {
  await heading('ログイン');
  expect(screen.getByRole('status').textContent).toContain(NOT_ADMIN);
  expect(session.tokens).toBeUndefined();
  expect(authModule.signOut).toHaveBeenCalledOnce();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(requests).toEqual([]);
};

describe.each([
  ['groups なし', undefined],
  ['administrators', ['administrators']],
  ['user', ['user']],
  ['配列でない admin', 'admin'],
])('管理者以外（%s）', (_, groups) => {
  test('ログインを拒否し、その後は管理者でログインできる', async () => {
    const requests = recordApiRequests();
    session.groups = groups;
    const { user } = open();

    await login(user);

    await expectRejected(requests);

    session.groups = ['admin'];
    useThreads();
    await login(user);
    await heading('投稿管理');
  });

  test.each([
    '/threads',
    '/incidents',
    '/incidents/019b6400-0000-7000-8000-0000000000a1',
    '/investigation',
  ])('%s の起動時の復元を拒否する', async (path) => {
    const requests = recordApiRequests();
    session.groups = groups;
    signedIn();

    open(path);

    await expectRejected(requests);
  });

  test('初回のパスワード変更の後も拒否する', async () => {
    const requests = recordApiRequests();
    session.groups = groups;
    newPasswordRequired();
    const { user } = open();
    await login(user);
    await heading('新しいパスワードの設定');

    await setPassword(user, PASSWORD);

    expect(authModule.confirmSignIn).toHaveBeenCalledOnce();
    await expectRejected(requests);
  });
});

describe('管理者', () => {
  test('ほかの group があっても、初回のパスワード変更の後に使える', async () => {
    useThreads();
    session.groups = ['user', 'admin'];
    newPasswordRequired();
    const { user } = open();
    await login(user);
    await heading('新しいパスワードの設定');

    await setPassword(user, PASSWORD);

    await heading('投稿管理');
    expect(window.location.pathname).toBe('/threads');
    expect(document.title).toBe('投稿管理 | 掲示板 管理画面');
  });

  test('掲示板 API が止まっていても、ログイン、移動、ログアウトができる', async () => {
    const requests = recordApiRequests();
    session.groups = ['admin'];
    const { user } = open('/unknown');

    await login(user);

    await heading('ページが見つかりません');
    expect(screen.getByText('user01')).toBeDefined();
    await user.click(screen.getByRole('link', { name: '投稿管理' }));
    await heading('投稿管理');
    await screen.findByRole('alert');
    expect(button('再試行')).toBeDefined();
    expect(screen.getByRole('navigation', { name: 'メニュー' })).toBeDefined();

    await user.click(button('ログアウト'));

    await heading('ログイン');
    expect(session.tokens).toBeUndefined();
    expect(new Set(requests)).toEqual(new Set(['/api/threads']));
  });

  test.each([
    ['一覧', '/threads', () => listResponse([summary(1, { updatedAt: 'broken' })])],
    ['詳細', `/threads/${THREAD_ID}`, () => HttpResponse.json({})],
  ])('%sの描画に失敗しても header が残り、移動すると復帰する', async (_, path, broken) => {
    // React が例外を console に出す
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let fixed = false;
    server.use(
      http.get('*/api/threads', () => (fixed ? listResponse([summary(1)]) : broken())),
      http.get('*/api/threads/:id', () => (fixed ? detailResponse() : broken())),
    );
    const { user } = openAdmin(path);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('処理に失敗しました');
    expect(screen.getByText('user01')).toBeDefined();
    expect(button('ログアウト')).toBeDefined();

    fixed = true;
    await user.click(screen.getByRole('link', { name: '投稿管理' }));

    await screen.findByRole('link', { name: '題名1' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('password と token を console に出さない', async () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
    const spies = methods.map((method) => vi.spyOn(console, method));
    server.use(http.get('*/api/threads', () => new HttpResponse(null, { status: 500 })));
    const { user } = open();
    session.groups = ['user'];
    await login(user);
    await screen.findByText(new RegExp(NOT_ADMIN));
    session.groups = ['admin'];
    await login(user);
    await screen.findByRole('alert');
    await user.click(button('ログアウト'));
    await heading('ログイン');

    await waitFor(() => expect(session.tokens).toBeUndefined());
    const output = JSON.stringify(spies.map((spy) => spy.mock.calls));
    expect(output).not.toContain(PASSWORD);
    expect(output).not.toContain('access-token');
  });
});
