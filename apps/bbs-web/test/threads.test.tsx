import { render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { StrictMode } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { App } from '../src/app';
import {
  apiFailure,
  button,
  detailResponse,
  expectNoViolations,
  heading,
  listResponse,
  openSignedIn,
  reply,
  server,
  summary,
  THREAD_ID,
  thread,
  useThreads,
} from './support';

const DETAIL = `/threads/${THREAD_ID}`;
const noContent = () => new HttpResponse(null, { status: 204 });
const more = () => button('続きを読み込む');
const links = () => screen.getAllByRole('link', { name: /^題名/ }).map((link) => link.textContent);
const confirmDelete = (answer = true) => vi.spyOn(window, 'confirm').mockReturnValue(answer);
const useDetail = (respond: () => Response) => server.use(http.get('*/api/threads/:id', respond));

describe('一覧', () => {
  test('応答の順に表示し、続きは重複を除いて追加する', async () => {
    const cursors: (string | null)[] = [];
    server.use(
      http.get('*/api/threads', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        cursors.push(cursor);
        return cursor
          ? listResponse([summary(1), summary(3)])
          : listResponse([summary(2), summary(1)], 'a+b/c=');
      }),
    );
    const { user, container } = openSignedIn();
    await screen.findByRole('link', { name: '題名2' });
    expect(links()).toEqual(['題名2', '題名1']);
    expect(container.querySelector('time')?.dateTime).toBe('2026-12-28T02:00:00.000Z');
    expect(document.title).toBe('スレッド一覧 | 掲示板');
    await expectNoViolations();

    await user.click(more());

    await screen.findByRole('link', { name: '題名3' });
    expect(links()).toEqual(['題名2', '題名1', '題名3']);
    expect(cursors).toContain('a+b/c=');
    expect(screen.queryByRole('button', { name: '続きを読み込む' })).toBeNull();
  });

  test('0 件', async () => {
    useThreads();

    openSignedIn();

    await screen.findByText('スレッドはまだありません');
  });

  test('次のページが 0 件でもよい', async () => {
    server.use(
      http.get('*/api/threads', ({ request }) =>
        request.url.includes('cursor') ? listResponse([]) : listResponse([summary(1)], 'next'),
      ),
    );
    const { user } = openSignedIn();
    await screen.findByRole('link', { name: '題名1' });

    await user.click(more());

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '続きを読み込む' })).toBeNull(),
    );
    expect(links()).toEqual(['題名1']);
  });

  test('続きと再取得の失敗では、内容を残す', async () => {
    let listCalls = 0;
    server.use(
      http.get('*/api/threads', ({ request }) => {
        if (request.url.includes('cursor') || listCalls > 0) return apiFailure(500);
        return listResponse([summary(1)], 'next');
      }),
      http.get('*/api/threads/:id', () => detailResponse()),
    );
    const { user } = openSignedIn();
    await screen.findByRole('link', { name: '題名1' });

    await user.click(more());
    await screen.findByRole('alert');
    expect(links()).toEqual(['題名1']);

    listCalls = 1;
    await user.click(screen.getByRole('link', { name: '題名1' }));
    await heading('題名1');
    await user.click(screen.getByRole('link', { name: '掲示板' }));
    await screen.findByRole('alert');
    expect(links()).toEqual(['題名1']);
  });

  test('該当しない URL', async () => {
    openSignedIn('/unknown');

    await heading('ページが見つかりません');
  });
});

describe('作成', () => {
  test('作成すると詳細に移る。連打しても 1 回だけ送る', async () => {
    const bodies: unknown[] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.post('*/api/threads', async ({ request }) => {
        bodies.push(await request.json());
        await released;
        return HttpResponse.json({ thread: thread() }, { status: 201 });
      }),
      http.get('*/api/threads/:id', () => detailResponse()),
    );
    useThreads();
    const { user } = openSignedIn();
    await user.click(await screen.findByRole('link', { name: 'スレッドを作成' }));
    await heading('スレッドの作成');
    expect(document.activeElement?.textContent).toBe('スレッドの作成');
    await expectNoViolations();
    await user.type(screen.getByLabelText('題名'), '題名1');
    await user.type(screen.getByLabelText('本文'), '本文です');

    await user.dblClick(button('作成'));
    expect(button('作成')).toHaveProperty('disabled', true);
    release();

    await heading('題名1');
    expect(window.location.pathname).toBe(DETAIL);
    expect(bodies).toEqual([{ title: '題名1', body: '本文です' }]);
  });
});

describe('詳細', () => {
  test('本文と返信を、HTML と解釈せず改行を保って表示する', async () => {
    const body = '<img src=x onerror=alert(1)>\n<b>太字</b>';
    useDetail(() => detailResponse([reply(1, { body })], { body, title: '<b>題</b>' }));

    const { container } = openSignedIn(DETAIL);

    await heading('<b>題</b>');
    const texts = container.querySelectorAll('.text');
    expect([...texts].map((e) => e.textContent)).toEqual([body, body]);
    expect(container.querySelector('img, b')).toBeNull();
    expect(document.activeElement?.textContent).toBe('<b>題</b>');
    await expectNoViolations();
  });

  test('canDelete が false なら削除ボタンがない', async () => {
    useDetail(() => detailResponse([reply(1, { canDelete: false })], { canDelete: false }));

    openSignedIn(DETAIL);

    await screen.findByText('返信1');
    expect(screen.queryByRole('button', { name: /削除/ })).toBeNull();
  });

  test('返信すると取り直し、入力を消して知らせる', async () => {
    const replies = [reply(1)];
    server.use(
      http.get('*/api/threads/:id', () => detailResponse(replies)),
      http.post('*/api/threads/:id/replies', () => {
        replies.push(reply(2));
        return HttpResponse.json({ reply: reply(2) }, { status: 201 });
      }),
    );
    const { user } = openSignedIn(DETAIL);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('返信の本文');
    await user.type(input, '返信2');

    await user.click(button('返信する'));

    await within(screen.getByRole('list')).findByText('返信2');
    expect(input.value).toBe('');
    expect(screen.getByRole('status').textContent).toBe('返信を投稿しました');
  });

  test('続きがあれば、新しい返信の場所を伝える', async () => {
    server.use(
      http.get('*/api/threads/:id', ({ request }) =>
        request.url.includes('cursor')
          ? detailResponse([reply(1), reply(2)])
          : detailResponse([reply(1)], { nextCursor: 'next' }),
      ),
      http.post('*/api/threads/:id/replies', () =>
        HttpResponse.json({ reply: reply(2) }, { status: 201 }),
      ),
    );
    const { user } = openSignedIn(DETAIL);
    await user.type(await screen.findByLabelText('返信の本文'), '返信2');

    await user.click(button('返信する'));

    await waitFor(() =>
      expect(screen.getByText(/返信を投稿しました/).textContent).toContain('続きを読み込む'),
    );
    await user.click(more());
    await screen.findByText('返信2');
    expect(screen.getAllByText('返信1')).toHaveLength(1);
  });

  test('返信後の取り直しの失敗は、投稿の失敗にしない', async () => {
    let posted = false;
    server.use(
      http.get('*/api/threads/:id', () => (posted ? apiFailure(500) : detailResponse([reply(1)]))),
      http.post('*/api/threads/:id/replies', () => {
        posted = true;
        return HttpResponse.json({ reply: reply(2) }, { status: 201 });
      }),
    );
    const { user } = openSignedIn(DETAIL);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('返信の本文');
    await user.type(input, '返信2');

    await user.click(button('返信する'));

    await screen.findByRole('alert');
    expect(input.value).toBe('');
    expect(screen.getByText('返信を投稿しました')).toBeDefined();
    expect(screen.getByText('返信1')).toBeDefined();
    expect(button('再試行')).toBeDefined();
  });

  test('返信の失敗では、入力を残す', async () => {
    server.use(
      http.get('*/api/threads/:id', () => detailResponse()),
      http.post('*/api/threads/:id/replies', () => apiFailure(400, '本文は長すぎます')),
    );
    const { user } = openSignedIn(DETAIL);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('返信の本文');
    await user.type(input, '返信');

    await user.click(button('返信する'));

    expect((await screen.findByRole('alert')).textContent).toContain('本文は長すぎます');
    expect(input.value).toBe('返信');
  });
});

describe('削除', () => {
  test.each([204, 404])('返信の削除が %i なら、取り直して消す', async (status) => {
    let deleted = false;
    server.use(
      http.get('*/api/threads/:id', () => detailResponse(deleted ? [] : [reply(1)])),
      http.delete('*/api/threads/:id/replies/:replyId', () => {
        deleted = true;
        return status === 204 ? noContent() : apiFailure(status);
      }),
    );
    const confirm = confirmDelete();
    const { user } = openSignedIn(DETAIL);

    await user.click(await screen.findByRole('button', { name: 'user02 の返信を削除' }));

    await screen.findByText('返信はまだありません');
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toBe('返信を削除しました');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('確認を取り消すと削除しない', async () => {
    // DELETE の handler がないので、送れば失敗する
    useDetail(() => detailResponse([reply(1)]));
    const confirm = confirmDelete(false);
    const { user } = openSignedIn(DETAIL);

    await user.click(await screen.findByRole('button', { name: 'スレッドを削除' }));
    await user.click(button('user02 の返信を削除'));

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(button('スレッドを削除')).toHaveProperty('disabled', false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test.each([204, 404])('スレッドの削除が %i なら、一覧から除く', async (status) => {
    server.use(
      http.get('*/api/threads/:id', () => detailResponse()),
      http.delete('*/api/threads/:id', () => (status === 204 ? noContent() : apiFailure(status))),
    );
    // 一覧への反映が遅れている状態
    useThreads(summary(1), summary(2));
    confirmDelete();
    const { user } = openSignedIn(DETAIL);

    await user.click(await screen.findByRole('button', { name: 'スレッドを削除' }));

    await screen.findByRole('link', { name: '題名2' });
    expect(window.location.pathname).toBe('/');
    expect(links()).toEqual(['題名2']);
    expect(screen.getByRole('status').textContent).toBe('スレッドを削除しました');
  });

  test('削除の通知は、再読み込みすると出ない', async () => {
    useDetail(() => detailResponse());
    server.use(http.delete('*/api/threads/:id', () => noContent()));
    useThreads(summary(2));
    confirmDelete();
    const { user, unmount } = openSignedIn(DETAIL);
    await user.click(await screen.findByRole('button', { name: 'スレッドを削除' }));
    await screen.findByText('スレッドを削除しました');

    // open() は history.state を消すので、直接描画する
    unmount();
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    await screen.findByRole('link', { name: '題名2' });
    expect(screen.queryByText('スレッドを削除しました')).toBeNull();
  });

  test('スレッドの削除が 500 なら画面に残り、もう一度押せる', async () => {
    let requests = 0;
    server.use(
      http.get('*/api/threads/:id', () => detailResponse()),
      http.delete('*/api/threads/:id', () => {
        requests += 1;
        return requests === 1 ? apiFailure(500) : noContent();
      }),
    );
    useThreads();
    confirmDelete();
    const { user } = openSignedIn(DETAIL);
    await user.click(await screen.findByRole('button', { name: 'スレッドを削除' }));
    await screen.findByRole('alert');
    expect(window.location.pathname).toBe(DETAIL);

    await user.click(button('スレッドを削除'));

    await heading('スレッド一覧');
    expect(requests).toBe(2);
  });
});
