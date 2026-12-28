import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { StrictMode } from 'react';
import { expect } from 'vitest';
import { App } from '../src/app';
import { signedIn } from './fake-auth';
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

export const open = (path = '/') => {
  window.history.replaceState(null, '', path);
  const user = userEvent.setup();
  const view = render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  return { user, ...view };
};

export const openSignedIn = (path = '/') => {
  signedIn();
  return open(path);
};

export const heading = (name: string) => screen.findByRole('heading', { level: 1, name });

export const button = (name: string) => screen.getByRole('button', { name });

export const expectNoViolations = async () => {
  // 配色は jsdom では判定できない
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
};
