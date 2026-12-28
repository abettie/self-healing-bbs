import { ApiError, apiError } from '@self-healing-bbs/shared/api';
import type { ApiEnv, User } from '@self-healing-bbs/shared/api';
import type { Hono } from 'hono';
import { validator } from 'hono/validator';
import { z } from 'zod';
import type { PostStore, Reply, ThreadSummary } from './post-store';
import type { Settings } from './settings';

const TITLE_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const BODY_FORBIDDEN = /(?![\t\n\r])\p{Cc}/u;

// message はそのまま画面に出るので、入力の値を入れない
const limited = (schema: z.ZodString, label: string, max: number, forbidden: RegExp) =>
  schema
    .refine((value) => value.trim() !== '', {
      error: `${label}を入力してください`,
      abort: true,
    })
    // 文字数は code point で数える
    .refine((value) => [...value].length <= max, `${label}は ${max} 文字以内で入力してください`)
    .refine(
      (value) => !forbidden.test(value) && value.isWellFormed(),
      `${label}に使用できない文字が含まれています`,
    );

const field = (label: string) => z.string({ error: `${label}を入力してください` });

const titleSchema = ({ titleMaxLength }: Settings) =>
  limited(field('題名').trim(), '題名', titleMaxLength, TITLE_FORBIDDEN);

const bodySchema = ({ bodyMaxLength }: Settings) =>
  limited(field('本文'), '本文', bodyMaxLength, BODY_FORBIDDEN);

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  // object でない body は、zod の英語の message になるので置き換える
  if (!issue?.path.length) throw apiError(400);
  throw new ApiError(400, 'bad_request', issue.message);
};

// ID の形式でないものは、存在しない投稿と同じに扱う
const postId = (value: string): string => {
  if (!z.uuid().safeParse(value).success) throw apiError(404);
  return value;
};

// 投稿者の sub は返さない
const toResponse = <T extends Reply | ThreadSummary>({ authorId, ...post }: T, user: User) => ({
  ...post,
  canDelete: user.isAdmin || authorId === user.id,
});

export const registerPostRoutes = (
  app: Hono<ApiEnv>,
  { getSettings, store }: { getSettings: () => Promise<Settings>; store: PostStore },
): void => {
  app.get('/api/threads', async (c) => {
    const { threads, nextCursor } = await store.listThreads(c.req.query('cursor'));
    const user = c.get('user');
    return c.json({ threads: threads.map((thread) => toResponse(thread, user)), nextCursor });
  });

  app.post(
    '/api/threads',
    validator('json', async (value) => {
      const settings = await getSettings();
      return parse(z.object({ title: titleSchema(settings), body: bodySchema(settings) }), value);
    }),
    async (c) => {
      const user = c.get('user');
      const thread = await store.createThread(user, c.req.valid('json'));
      return c.json({ thread: toResponse(thread, user) }, 201);
    },
  );

  app.get('/api/threads/:threadId', async (c) => {
    const threadId = postId(c.req.param('threadId'));
    const { thread, replies, nextCursor } = await store.getThread(threadId, c.req.query('cursor'));
    const user = c.get('user');
    return c.json({
      thread: toResponse(thread, user),
      replies: replies.map((reply) => toResponse(reply, user)),
      nextCursor,
    });
  });

  app.delete('/api/threads/:threadId', async (c) => {
    await store.deleteThread(c.get('user'), postId(c.req.param('threadId')));
    return c.body(null, 204);
  });

  app.post(
    '/api/threads/:threadId/replies',
    validator('json', async (value) =>
      parse(z.object({ body: bodySchema(await getSettings()) }), value),
    ),
    async (c) => {
      const user = c.get('user');
      const threadId = postId(c.req.param('threadId'));
      const reply = await store.createReply(user, threadId, c.req.valid('json'));
      return c.json({ reply: toResponse(reply, user) }, 201);
    },
  );

  app.delete('/api/threads/:threadId/replies/:replyId', async (c) => {
    await store.deleteReply(
      c.get('user'),
      postId(c.req.param('threadId')),
      postId(c.req.param('replyId')),
    );
    return c.body(null, 204);
  });
};
