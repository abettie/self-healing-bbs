import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import type { UserEvent } from '@testing-library/user-event';
import { StrictMode } from 'react';
import type { ReactNode } from 'react';
import { expect } from 'vitest';
import { authModule, PASSWORD } from './fake-auth';
import { server } from './server';

export const THREAD_ID = '019b6400-0000-7000-8000-000000000001';

export const summary = (n: number, extra: object = {}) => ({
  id: `019b6400-0000-7000-8000-00000000000${n}`,
  title: `題名${n}`,
  authorName: 'user01',
  createdAt: '2026-12-28T01:00:00.000Z',
  updatedAt: '2026-12-28T02:00:00.000Z',
  canDelete: true,
  ...extra,
});

export const thread = (extra: object = {}) => ({ ...summary(1), body: '本文です', ...extra });

export const reply = (n: number, extra: object = {}) => ({
  id: `019b6436-ee80-7000-8000-00000000000${n}`,
  body: `返信${n}`,
  authorName: 'user02',
  createdAt: '2026-12-28T02:00:00.000Z',
  canDelete: true,
  ...extra,
});

export const listResponse = (threads: object[], nextCursor: string | null = null) =>
  HttpResponse.json({ threads, nextCursor });

export const detailResponse = (
  replies: object[] = [],
  { nextCursor = null, ...extra }: { nextCursor?: string | null; [key: string]: unknown } = {},
) => HttpResponse.json({ thread: thread(extra), replies, nextCursor });

export const apiFailure = (status: number, message = 'API の説明', requestId = 'req-123') =>
  HttpResponse.json({ error: { code: 'x', message, requestId } }, { status });

export const useThreads = (...threads: object[]) =>
  server.use(http.get('*/api/threads', () => listResponse(threads)));

export const renderApp = (app: ReactNode, path: string) => {
  window.history.replaceState(null, '', path);
  const user = userEvent.setup();
  const view = render(<StrictMode>{app}</StrictMode>);
  return { user, ...view };
};

export const heading = (name: string) => screen.findByRole('heading', { level: 1, name });

/** 見出しへの focus は、表示の直後の effect で移るので、移るまで待つ。 */
export const expectHeadingFocused = async (name: string) => {
  const element = await heading(name);
  await waitFor(() => expect(document.activeElement).toBe(element));
};

export const button = (name: string) => screen.getByRole('button', { name });

export const expectNoViolations = async () => {
  // 配色は jsdom では判定できない
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
};

export const login = async (user: UserEvent, email = 'user01@example.com') => {
  await heading('ログイン');
  await user.type(screen.getByLabelText('メールアドレス'), email);
  await user.type(screen.getByLabelText('パスワード'), PASSWORD);
  await user.click(button('ログイン'));
};

export const newPasswordRequired = () =>
  authModule.signIn.mockResolvedValue({
    isSignedIn: false,
    nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
  });

export const setPassword = async (user: UserEvent, password: string, confirmation = password) => {
  await user.type(screen.getByLabelText('新しいパスワード'), password);
  await user.type(screen.getByLabelText('新しいパスワード（確認）'), confirmation);
  await user.click(button('設定してログイン'));
};
