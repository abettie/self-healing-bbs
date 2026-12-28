import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient, QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { ApiError, apiError } from '@self-healing-bbs/shared/api';
import type { User } from '@self-healing-bbs/shared/api';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { AppConfigError } from './settings';

export interface Reply {
  id: string;
  body: string;
  authorId: string;
  authorName: string;
  createdAt: string;
}

export interface Thread extends Reply {
  title: string;
  updatedAt: string;
}

export type ThreadSummary = Omit<Thread, 'body'>;

type Item = Record<string, string>;

const INDEX = 'gsi1';
const LIST_PARTITION = 'THREADS';
const THREAD_PREFIX = 'THREAD#';
const REPLY_PREFIX = 'REPLY#';
const THREADS_PER_PAGE = 20;
const REPLIES_PER_PAGE = 50;
const MAX_ATTEMPTS = 3;

const threadPk = (threadId: string) => `${THREAD_PREFIX}${threadId}`;
const threadKey = (threadId: string) => ({ pk: threadPk(threadId), sk: 'META' });
const replyKey = (threadId: string, replyId: string) => ({
  pk: threadPk(threadId),
  sk: `${REPLY_PREFIX}${replyId}`,
});

const threadCursor = z.tuple([z.iso.datetime({ precision: 3 }), z.uuid()]);

const invalidCursor = () => new ApiError(400, 'bad_request', 'cursor が正しくありません');

// DynamoDB に不正な key を送らないように、形式を確かめてから組み立てる
const threadStartKey = (cursor: string) => {
  const parsed = threadCursor.safeParse(cursor.split('_'));
  if (!parsed.success) throw invalidCursor();
  const [updatedAt, threadId] = parsed.data;
  return { ...threadKey(threadId), gsi1pk: LIST_PARTITION, gsi1sk: `${updatedAt}#${threadId}` };
};

const replyStartKey = (threadId: string, cursor: string) => {
  if (!z.uuid().safeParse(cursor).success) throw invalidCursor();
  return replyKey(threadId, cursor);
};

const toReply = ({ sk, body, authorId, authorName, createdAt }: Item): Reply => ({
  id: sk!.slice(REPLY_PREFIX.length),
  body: body!,
  authorId: authorId!,
  authorName: authorName!,
  createdAt: createdAt!,
});

const toThreadSummary = (item: Item): ThreadSummary => ({
  id: item.pk!.slice(THREAD_PREFIX.length),
  title: item.title!,
  authorId: item.authorId!,
  authorName: item.authorName!,
  createdAt: item.createdAt!,
  updatedAt: item.updatedAt!,
});

const reasonsOf = (error: unknown): (string | undefined)[] =>
  error instanceof TransactionCanceledException
    ? (error.CancellationReasons ?? []).map(({ Code }) => Code)
    : [];

const isConflict = (error: unknown): boolean => {
  const reasons = reasonsOf(error);
  return (
    error instanceof TransactionConflictException ||
    (reasons.includes('TransactionConflict') &&
      reasons.every((code) => code === 'None' || code === 'TransactionConflict'))
  );
};

// SDK は transaction の競合を再試行しない。ID と日時は operation の中で作り直す
const retryOnConflict = async <T>(operation: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100));
    }
  }
};

// 本人か管理者だけが対象にできる条件
const ownedBy = (user: User) =>
  user.isAdmin
    ? { condition: 'attribute_exists(pk)', values: {} }
    : { condition: 'attribute_exists(pk) AND authorId = :sub', values: { ':sub': user.id } };

export const createPostStore = ({
  client,
  tableName,
}: {
  client: DynamoDBDocumentClient;
  tableName: string | undefined;
}) => {
  const table = () => {
    if (!tableName) throw new AppConfigError('POSTS_TABLE_NAME is not set');
    return tableName;
  };

  const queryReplies = (
    threadId: string,
    options: { startKey?: Record<string, unknown>; keysOnly?: boolean },
  ): Promise<QueryCommandOutput> =>
    client.send(
      new QueryCommand({
        TableName: table(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': threadPk(threadId), ':prefix': REPLY_PREFIX },
        ProjectionExpression: options.keysOnly ? 'pk, sk' : undefined,
        ConsistentRead: true,
        Limit: REPLIES_PER_PAGE,
        ExclusiveStartKey: options.startKey,
      }),
    );

  return {
    async listThreads(cursor?: string) {
      const startKey = cursor === undefined ? undefined : threadStartKey(cursor);
      const { Items = [], LastEvaluatedKey } = await client.send(
        new QueryCommand({
          TableName: table(),
          IndexName: INDEX,
          KeyConditionExpression: 'gsi1pk = :pk',
          ExpressionAttributeValues: { ':pk': LIST_PARTITION },
          ScanIndexForward: false,
          Limit: THREADS_PER_PAGE,
          ExclusiveStartKey: startKey,
        }),
      );
      return {
        threads: (Items as Item[]).map(toThreadSummary),
        nextCursor: LastEvaluatedKey ? (LastEvaluatedKey as Item).gsi1sk!.replace('#', '_') : null,
      };
    },

    async getThread(threadId: string, cursor?: string) {
      const startKey = cursor === undefined ? undefined : replyStartKey(threadId, cursor);
      const [{ Item }, { Items = [], LastEvaluatedKey }] = await Promise.all([
        client.send(
          new GetCommand({ TableName: table(), Key: threadKey(threadId), ConsistentRead: true }),
        ),
        queryReplies(threadId, { startKey }),
      ]);
      if (!Item || Item.deletedAt) throw apiError(404);
      return {
        thread: { ...toThreadSummary(Item as Item), body: (Item as Item).body! },
        replies: (Items as Item[]).map(toReply),
        nextCursor: LastEvaluatedKey
          ? (LastEvaluatedKey as Item).sk!.slice(REPLY_PREFIX.length)
          : null,
      };
    },

    async createThread(user: User, { title, body }: { title: string; body: string }) {
      const id = uuidv7();
      const now = new Date().toISOString();
      const attributes = {
        title,
        body,
        authorId: user.id,
        authorName: user.name,
        createdAt: now,
        updatedAt: now,
      };
      await client.send(
        new PutCommand({
          TableName: table(),
          Item: {
            ...threadKey(id),
            gsi1pk: LIST_PARTITION,
            gsi1sk: `${now}#${id}`,
            ...attributes,
          },
        }),
      );
      return { id, ...attributes };
    },

    async createReply(user: User, threadId: string, { body }: { body: string }) {
      try {
        return await retryOnConflict(async () => {
          const id = uuidv7();
          const now = new Date().toISOString();
          const attributes = { body, authorId: user.id, authorName: user.name, createdAt: now };
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: table(),
                    Item: { ...replyKey(threadId, id), ...attributes },
                  },
                },
                {
                  Update: {
                    TableName: table(),
                    Key: threadKey(threadId),
                    UpdateExpression: 'SET updatedAt = :now, gsi1sk = :gsi1sk',
                    ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deletedAt)',
                    ExpressionAttributeValues: { ':now': now, ':gsi1sk': `${now}#${threadId}` },
                  },
                },
              ],
            }),
          );
          return { id, ...attributes };
        });
      } catch (error) {
        if (reasonsOf(error).includes('ConditionalCheckFailed')) throw apiError(404);
        throw error;
      }
    },

    async deleteReply(user: User, threadId: string, replyId: string) {
      const { condition, values } = ownedBy(user);
      try {
        await client.send(
          new DeleteCommand({
            TableName: table(),
            Key: replyKey(threadId, replyId),
            ConditionExpression: condition,
            ExpressionAttributeValues: user.isAdmin ? undefined : values,
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          }),
        );
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        throw apiError(error.Item ? 403 : 404);
      }
    },

    async deleteThread(user: User, threadId: string) {
      const { condition, values } = ownedBy(user);
      const Key = threadKey(threadId);

      // 先に一覧、詳細、返信の対象から外してから、返信を消す
      try {
        await retryOnConflict(() =>
          client.send(
            new UpdateCommand({
              TableName: table(),
              Key,
              UpdateExpression: 'SET deletedAt = :now REMOVE gsi1pk, gsi1sk',
              ConditionExpression: condition,
              ExpressionAttributeValues: { ':now': new Date().toISOString(), ...values },
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
            }),
          ),
        );
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        // 削除中のスレッドは、無いものとして扱う
        throw apiError(error.Item && !error.Item.deletedAt ? 403 : 404);
      }

      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await queryReplies(threadId, { startKey, keysOnly: true });
        await Promise.all(
          (page.Items ?? []).map((key) =>
            client.send(new DeleteCommand({ TableName: table(), Key: key })),
          ),
        );
        startKey = page.LastEvaluatedKey;
      } while (startKey);

      // 条件で取り消される返信の transaction と競合しうる
      await retryOnConflict(() => client.send(new DeleteCommand({ TableName: table(), Key })));
    },
  };
};

export type PostStore = ReturnType<typeof createPostStore>;
