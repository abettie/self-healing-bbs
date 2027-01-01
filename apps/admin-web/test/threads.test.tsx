import { render, screen, waitFor } from '@testing-library/react';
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
  openAdmin,
  reply,
  server,
  summary,
  THREAD_ID,
  useThreads,
} from './support';

const DETAIL = `/threads/${THREAD_ID}`;
const INTERRUPTED = '削除が途中で止まっている可能性があります';
const noContent = () => new HttpResponse(null, { status: 204 });
const links = () => screen.getAllByRole('link', { name: /^題名/ }).map((link) => link.textContent);
const confirmDelete = (answer = true) => vi.spyOn(window, 'confirm').mockReturnValue(answer);
const useDetail = (respond: () => Response) => server.use(http.get('*/api/threads/:id', respond));
const deleteThreadButton = () => screen.findByRole('button', { name: 'スレッドを削除' });
const deleteReplyButton = () => screen.findByRole('button', { name: 'user02 の返信を削除' });

/** DELETE に順に応答し、受けた path を記録する。最後の応答は繰り返す。 */
const respondDelete = (...responses: (() => Response | Promise<Response>)[]) => {
  const paths: string[] = [];
  server.use(
    http.delete('*/api/threads/*', ({ request }) => {
      paths.push(new URL(request.url).pathname);
      return (responses[paths.length - 1] ?? responses.at(-1)!)();
    }),
  );
  return paths;
};

describe('一覧', () => {
  test('続きは重複を除いて追加し、作成と削除の操作はない', async () => {
    server.use(
      http.get('*/api/threads', ({ request }) =>
        new URL(request.url).searchParams.get('cursor') === 'next'
          ? listResponse([summary(1), summary(3)])
          : listResponse([summary(2), summary(1)], 'next'),
      ),
    );
    const { user } = openAdmin();
    await screen.findByRole('link', { name: '題名2' });
    await expectNoViolations();

    await user.click(button('続きを読み込む'));

    await screen.findByRole('link', { name: '題名3' });
    expect(links()).toEqual(['題名2', '題名1', '題名3']);
    expect(screen.queryByRole('link', { name: 'スレッドを作成' })).toBeNull();
    expect(screen.queryByRole('button', { name: /削除/ })).toBeNull();
  });
});

describe('詳細', () => {
  test('HTML と解釈せずに表示し、返信の入力欄はない', async () => {
    const body = '<img src=x onerror=alert(1)>\n<b>太字</b>';
    useDetail(() => detailResponse([reply(1, { body })], { body, title: '<b>題</b>' }));
    useThreads();

    const { user, container } = openAdmin(DETAIL);

    await heading('<b>題</b>');
    const texts = container.querySelectorAll('.text');
    expect([...texts].map((e) => e.textContent)).toEqual([body, body]);
    expect(container.querySelector('img, b')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    await expectNoViolations();

    await user.click(screen.getByRole('link', { name: '投稿の一覧に戻る' }));
    await heading('投稿管理');
  });

  test('canDelete が false なら削除ボタンがない', async () => {
    useDetail(() => detailResponse([reply(1, { canDelete: false })], { canDelete: false }));

    openAdmin(DETAIL);

    await screen.findByText('返信1');
    expect(screen.queryByRole('button', { name: /削除/ })).toBeNull();
  });
});

describe('スレッドの削除', () => {
  test('確認に対象と返信も消えることを示し、取り消すと送らない', async () => {
    useDetail(() => detailResponse());
    const paths = respondDelete(noContent);
    const confirm = confirmDelete(false);
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteThreadButton());

    const message = confirm.mock.calls[0]![0];
    for (const text of ['題名1', 'user01', 'すべての返信も', '取り消せません']) {
      expect(message).toContain(text);
    }
    expect(paths).toEqual([]);
  });

  test.each([204, 404])('%i なら一覧に移り、一覧から除く', async (status) => {
    useDetail(() => detailResponse());
    const paths = respondDelete(() => (status === 204 ? noContent() : apiFailure(status)));
    // 一覧への反映が遅れている状態
    useThreads(summary(1), summary(2));
    confirmDelete();
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteThreadButton());

    await screen.findByRole('link', { name: '題名2' });
    expect(paths).toEqual([`/api/threads/${THREAD_ID}`]);
    expect(window.location.pathname).toBe('/threads');
    expect(links()).toEqual(['題名2']);
    expect(screen.getByRole('status').textContent).toBe('スレッドを削除しました');
  });

  test('削除の通知は、再読み込みすると出ない', async () => {
    useDetail(() => detailResponse());
    server.use(http.delete('*/api/threads/:id', () => noContent()));
    useThreads(summary(2));
    confirmDelete();
    const { user, unmount } = openAdmin(DETAIL);
    await user.click(await deleteThreadButton());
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

  test.each([
    ['500', () => apiFailure(500)],
    ['通信の失敗', () => HttpResponse.error()],
  ])('%sなら続きから消えることを示し、もう一度押すと成功する', async (_, failure) => {
    useDetail(() => detailResponse());
    const paths = respondDelete(failure, noContent);
    useThreads();
    confirmDelete();
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteThreadButton());

    expect((await screen.findByRole('alert')).textContent).toContain(INTERRUPTED);
    expect(window.location.pathname).toBe(DETAIL);

    await user.click(button('スレッドを削除'));

    await heading('投稿管理');
    expect(paths).toHaveLength(2);
  });

  test('403 では再実行の案内を出さない', async () => {
    useDetail(() => detailResponse());
    respondDelete(() => apiFailure(403));
    confirmDelete();
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteThreadButton());

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('権限がありません');
    expect(alert.textContent).not.toContain(INTERRUPTED);
    expect(button('スレッドを削除')).toHaveProperty('disabled', false);
  });

  test('送信中は無効にし、画面を離れた後は移動させない', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    useDetail(() => detailResponse());
    const paths = respondDelete(async () => {
      await released;
      return noContent();
    });
    useThreads(summary(2));
    confirmDelete();
    const { user } = openAdmin(DETAIL);

    await user.dblClick(await deleteThreadButton());
    expect(button('スレッドを削除')).toHaveProperty('disabled', true);
    await waitFor(() => expect(paths).toHaveLength(1));

    await user.click(screen.getByRole('link', { name: '投稿管理' }));
    await screen.findByRole('link', { name: '題名2' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(paths).toHaveLength(1);
    expect(screen.queryByText('スレッドを削除しました')).toBeNull();
  });
});

describe('返信の削除', () => {
  test.each([
    ['50 文字ちょうどは省略しない', '𠮷'.repeat(50), `本文: ${'𠮷'.repeat(50)}`],
    ['50 文字を超えたら省略する', '𠮷'.repeat(51), `本文: ${'𠮷'.repeat(50)}…`],
  ])('確認の本文は%s', async (_, body, expected) => {
    useDetail(() => detailResponse([reply(1, { body })]));
    const paths = respondDelete(noContent);
    const confirm = confirmDelete(false);
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteReplyButton());

    const message = confirm.mock.calls[0]![0]!;
    expect(message).toContain('投稿者: user02');
    expect(message.endsWith(expected)).toBe(true);
    expect(paths).toEqual([]);
  });

  test.each([204, 404])('%i なら取り直して知らせる', async (status) => {
    let deleted = false;
    useDetail(() => detailResponse(deleted ? [] : [reply(1)]));
    const paths = respondDelete(() => {
      deleted = true;
      return status === 204 ? noContent() : apiFailure(status);
    });
    confirmDelete();
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteReplyButton());

    await screen.findByText('返信はまだありません');
    expect(paths).toEqual([`/api/threads/${THREAD_ID}/replies/${reply(1).id}`]);
    expect(screen.getByRole('status').textContent).toBe('返信を削除しました');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('失敗はその返信の所に示し、もう一度押せる', async () => {
    useDetail(() => detailResponse([reply(1)]));
    const paths = respondDelete(() => apiFailure(500));
    confirmDelete();
    const { user } = openAdmin(DETAIL);

    await user.click(await deleteReplyButton());

    const alert = await screen.findByRole('alert');
    expect(alert.closest('li')?.textContent).toContain('返信1');
    expect(alert.textContent).not.toContain(INTERRUPTED);
    await user.click(button('user02 の返信を削除'));
    await waitFor(() => expect(paths).toHaveLength(2));
  });
});
