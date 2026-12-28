import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { authError, authModule, session } from './fake-auth';
import { server } from './server';
import { apiFailure, button, heading, listResponse, openSignedIn, summary } from './support';

/** 一覧の取得に順に応答し、受けた Authorization を記録する。最後の応答は繰り返す。 */
const respond = (...responses: (() => Response)[]) => {
  const authorizations: (string | null)[] = [];
  server.use(
    http.get('*/api/threads', ({ request }) => {
      authorizations.push(request.headers.get('Authorization'));
      return (responses[authorizations.length - 1] ?? responses.at(-1)!)();
    }),
  );
  return authorizations;
};

const ok = () => listResponse([summary(1)]);
const unauthorized = () => HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });

const submitThread = async () => {
  const view = openSignedIn('/threads/new');
  await heading('スレッドの作成');
  await view.user.type(screen.getByLabelText('題名'), '入力した題名');
  await view.user.type(screen.getByLabelText('本文'), '入力した本文');
  await view.user.click(button('作成'));
  return view;
};

const expectInputKept = () => {
  expect(screen.getByLabelText<HTMLInputElement>('題名').value).toBe('入力した題名');
  expect(screen.getByLabelText<HTMLTextAreaElement>('本文').value).toBe('入力した本文');
};

describe('token と期限切れ', () => {
  test('access token だけを Authorization に付ける', async () => {
    const authorizations = respond(ok);

    openSignedIn();

    await screen.findByRole('link', { name: '題名1' });
    expect(new Set(authorizations)).toEqual(new Set(['Bearer access-token-1']));
  });

  test('401 なら強制的に更新して、1 回だけ送り直す', async () => {
    const authorizations = respond(unauthorized, ok);

    openSignedIn();

    await screen.findByRole('link', { name: '題名1' });
    expect(authorizations).toEqual(['Bearer access-token-1', 'Bearer access-token-2']);
  });

  test('送り直しても 401 なら、ログイン画面に移って token を消す', async () => {
    const authorizations = respond(unauthorized);

    openSignedIn();

    await heading('ログイン');
    expect(screen.getByRole('status').textContent).toContain('有効期限が切れました');
    expect(authorizations).toHaveLength(2);
    expect(session.tokens).toBeUndefined();
  });

  test('更新できなければ、ログイン画面に移る', async () => {
    const authorizations = respond(ok);
    const { user } = openSignedIn('/threads/new');
    await heading('スレッドの作成');
    delete session.tokens;

    await user.click(button('作成'));

    await heading('ログイン');
    expect(screen.getByRole('status').textContent).toContain('有効期限が切れました');
    expect(authorizations).toEqual([]);
    expect(window.location.pathname).toBe('/threads/new');
  });

  test('失効した token の例外も、ログイン画面に移る', async () => {
    const { user } = openSignedIn('/threads/new');
    await heading('スレッドの作成');
    authModule.fetchAuthSession.mockRejectedValue(authError('TokenRevokedException'));

    await user.click(button('作成'));

    await heading('ログイン');
  });

  test('同時に期限切れになっても、ログアウトは 1 回', async () => {
    server.use(
      http.get('*/api/threads/:id', unauthorized),
      http.post('*/api/threads/:id/replies', unauthorized),
    );

    openSignedIn('/threads/x');

    await heading('ログイン');
    expect(authModule.signOut).toHaveBeenCalledOnce();
  });

  test('token の更新の通信に失敗しても、ログインは保つ', async () => {
    const { user } = openSignedIn('/threads/new');
    await heading('スレッドの作成');
    authModule.fetchAuthSession.mockRejectedValue(authError('NetworkError'));

    await user.click(button('作成'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('通信できません');
    expect(alert.textContent).not.toContain('完了している可能性');
    expect(authModule.signOut).not.toHaveBeenCalled();
  });
});

describe('エラーの表示', () => {
  test.each([
    [400, 'API の説明'],
    [403, '権限がありません'],
    [404, '見つかりません'],
    [429, '混み合っています'],
    [500, 'サーバーでエラーが発生しました'],
    [503, 'サーバーでエラーが発生しました'],
  ])('%i は status に応じた文言と エラー ID を表示する', async (status, message) => {
    const authorizations = respond(() => apiFailure(status));

    openSignedIn();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).toContain('エラー ID: req-123');
    // StrictMode でも、失敗した要求を自動では送り直さない
    expect(authorizations.length).toBe(1);
  });

  test.each([
    ['HTTP API の形', 400, '{"message":"Bad Request"}', '入力内容を確認してください'],
    ['HTML', 503, '<html>Service Unavailable</html>', 'サーバーでエラー'],
    ['200 の HTML', 200, '<!doctype html>', 'サーバーでエラー'],
  ])('応答が%sでも文言を表示する', async (_, status, body, message) => {
    respond(() => new HttpResponse(body, { status }));

    openSignedIn();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).not.toContain('エラー ID');
    expect(alert.textContent).not.toContain('Bad Request');
  });

  test('閲覧の通信の失敗は、再試行できる', async () => {
    respond(() => HttpResponse.error(), ok);
    const { user } = openSignedIn();
    expect((await screen.findByRole('alert')).textContent).toContain('通信できません');

    await user.click(button('再試行'));

    await screen.findByRole('link', { name: '題名1' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('body の読み取り中の失敗も通信エラーにする', async () => {
    respond(
      () =>
        new HttpResponse(
          new ReadableStream({
            start: (controller) => controller.error(new TypeError('terminated')),
          }),
        ),
    );

    openSignedIn();

    expect((await screen.findByRole('alert')).textContent).toContain('通信できません');
  });

  test('応答がなければ 20 秒で打ち切る', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(100));
    server.use(http.get('*/api/threads', () => new Promise<never>(() => {})));

    openSignedIn();

    expect((await screen.findByRole('alert')).textContent).toContain('通信できません');
    expect(spy).toHaveBeenCalledWith(20_000);
  });

  test('投稿の通信の失敗は、完了の可能性を伝え、入力を残す', async () => {
    server.use(http.post('*/api/threads', () => HttpResponse.error()));

    await submitThread();

    expect((await screen.findByRole('alert')).textContent).toContain('完了している可能性');
    expectInputKept();
    expect(button('作成')).toHaveProperty('disabled', false);
  });

  test('投稿の 500 は送り直さず、入力を残す', async () => {
    let requests = 0;
    server.use(
      http.post('*/api/threads', () => {
        requests += 1;
        return apiFailure(500);
      }),
    );

    await submitThread();

    await screen.findByRole('alert');
    expect(requests).toBe(1);
    expectInputKept();
  });
});
