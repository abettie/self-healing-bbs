import { z } from 'zod';
import { ProbeError } from './probe-error';
import type { Stage } from './probe-error';

const REQUEST_TIMEOUT_MS = 7000;

const post = z.object({ id: z.uuid(), title: z.string(), body: z.string() });
const listSchema = z.object({
  threads: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      createdAt: z.iso.datetime(),
      canDelete: z.boolean(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
const createSchema = z.object({ thread: post });
const detailSchema = z.object({ thread: post, replies: z.array(z.unknown()) });

export type ThreadSummary = z.infer<typeof listSchema>['threads'][number];
export type Post = z.infer<typeof post>;

interface Reply {
  status: number;
  apiRequestId: string | undefined;
  text: string;
  retried: boolean;
}

export type ApiClient = ReturnType<typeof createApiClient>;

export const createApiClient = ({
  fetch,
  baseUrl,
  token,
  deadline,
  now,
}: {
  fetch: typeof globalThis.fetch;
  baseUrl: string;
  token: string;
  deadline: number;
  now: () => number;
}) => {
  const send = async (
    stage: Stage,
    method: string,
    path: string,
    body?: object,
    retried = false,
  ): Promise<Reply> => {
    const url = new URL(path, baseUrl);
    const remaining = deadline - now();
    if (remaining <= 0) throw new ProbeError(stage, 'timeout');

    const controller = new AbortController();
    // 本文を読み終えるまでを、1 回の timeout と全体の期限の短い方で打ち切る
    const timer = setTimeout(() => controller.abort(), Math.min(REQUEST_TIMEOUT_MS, remaining));
    let response: Response | undefined;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: controller.signal,
      });
      return {
        status: response.status,
        apiRequestId: response.headers.get('apigw-requestid') ?? undefined,
        text: await response.text(),
        retried,
      };
    } catch (error) {
      const reason = controller.signal.aborted ? 'timeout' : 'network error';
      // 応答が返った後は、処理が済んでいるのでやり直さない
      if (!response && !retried && now() < deadline) {
        return await send(stage, method, path, body, true);
      }
      throw new ProbeError(stage, reason, {
        status: response?.status,
        apiRequestId: response?.headers.get('apigw-requestid') ?? undefined,
        origin: error,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const failure = (stage: Stage, reason: string, { status, apiRequestId }: Reply) =>
    new ProbeError(stage, reason, { status, apiRequestId });

  const json = <T>(stage: Stage, reply: Reply, expected: number, schema: z.ZodType<T>): T => {
    if (reply.status !== expected) throw failure(stage, `HTTP ${reply.status}`, reply);
    let value: unknown;
    try {
      value = JSON.parse(reply.text);
    } catch {
      // parse のエラーの message には応答の中身が入るので、引き継がない
      throw failure(stage, 'unexpected response', reply);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw failure(stage, 'unexpected response', reply);
    return parsed.data;
  };

  // 中身が送った値と違うときの失敗にも、応答の情報を残す
  const checked = <T>(stage: Stage, reply: Reply, value: T) => ({
    value,
    mismatch: () => failure(stage, 'unexpected response', reply),
  });

  return {
    async list(): Promise<ThreadSummary[]> {
      const reply = await send('list', 'GET', '/api/threads');
      return json('list', reply, 200, listSchema).threads;
    },
    async create(input: { title: string; body: string }) {
      const reply = await send('create', 'POST', '/api/threads', input);
      return checked('create', reply, json('create', reply, 201, createSchema).thread);
    },
    async detail(id: string) {
      const reply = await send('detail', 'GET', `/api/threads/${id}`);
      return checked('detail', reply, json('detail', reply, 200, detailSchema).thread);
    },
    async remove(
      stage: 'cleanup' | 'delete',
      id: string,
      allowNotFound: 'never' | 'after-retry' | 'always',
    ): Promise<void> {
      const reply = await send(stage, 'DELETE', `/api/threads/${id}`);
      const gone =
        reply.status === 404 &&
        (allowNotFound === 'always' || (allowNotFound === 'after-retry' && reply.retried));
      if (reply.status !== 204 && !gone) throw failure(stage, `HTTP ${reply.status}`, reply);
    },
  };
};
