import type { ApiRequest } from './request';

export interface ThreadSummary {
  id: string;
  title: string;
  authorName: string;
  createdAt: string;
  updatedAt: string;
  canDelete: boolean;
}

export interface Thread extends ThreadSummary {
  body: string;
}

export interface Reply {
  id: string;
  body: string;
  authorName: string;
  createdAt: string;
  canDelete: boolean;
}

const threadPath = (threadId: string) => `/api/threads/${encodeURIComponent(threadId)}`;

const withCursor = (path: string, cursor: string | null) =>
  cursor === null ? path : `${path}?cursor=${encodeURIComponent(cursor)}`;

export const createBbsApi = (request: ApiRequest) => ({
  listThreads: (cursor: string | null, signal?: AbortSignal) =>
    request<{ threads: ThreadSummary[]; nextCursor: string | null }>(
      withCursor('/api/threads', cursor),
      { signal },
    ),
  getThread: (threadId: string, cursor: string | null, signal?: AbortSignal) =>
    request<{ thread: Thread; replies: Reply[]; nextCursor: string | null }>(
      withCursor(threadPath(threadId), cursor),
      { signal },
    ),
  createThread: (input: { title: string; body: string }) =>
    request<{ thread: Thread }>('/api/threads', { method: 'POST', body: input }),
  deleteThread: (threadId: string) => request<void>(threadPath(threadId), { method: 'DELETE' }),
  createReply: (threadId: string, input: { body: string }) =>
    request<{ reply: Reply }>(`${threadPath(threadId)}/replies`, { method: 'POST', body: input }),
  deleteReply: (threadId: string, replyId: string) =>
    request<void>(`${threadPath(threadId)}/replies/${encodeURIComponent(replyId)}`, {
      method: 'DELETE',
    }),
});
