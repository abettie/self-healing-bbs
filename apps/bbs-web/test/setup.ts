import { cleanup, configure } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { server } from './server';

vi.mock('aws-amplify/auth', async () => (await import('./fake-auth')).authModule);

// index.html と同じ
document.documentElement.lang = 'ja';

// axe が呼ぶ。jsdom は実装していないので、警告が出ないようにする
HTMLCanvasElement.prototype.getContext = () => null;

// 並列実行で遅くなっても失敗しないように
configure({ asyncUtilTimeout: 3000 });

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(async () => {
  (await import('./fake-auth')).resetAuth();
  window.sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());
