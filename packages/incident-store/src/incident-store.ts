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
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { v7 as uuidv7 } from 'uuid';
import type { AlarmEvent, Change, Incident, Latest, Task } from './types';

const INDEX_PARTITION = 'INCIDENTS';
const CONTROL = 'CONTROL';
const TASK_PREFIX = 'TASK#';
const LEASE_MS = 45_000;
const DAY_SECONDS = 24 * 60 * 60;
const RETENTION_DAYS = 90;
const TASK_RETENTION_DAYS = 1;

const latestKey = { pk: CONTROL, sk: 'LATEST' };
const settingsKey = { pk: CONTROL, sk: 'SETTINGS' };
const taskKey = (taskId: string) => ({ pk: CONTROL, sk: `${TASK_PREFIX}${taskId}` });
const incidentPk = (incidentId: string) => `INC#${incidentId}`;

const expiresAt = (now: Date, days: number) =>
  Math.floor(now.getTime() / 1000) + days * DAY_SECONDS;

// undefined の属性は marshall できない
const compact = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

// table の key などを除いて、インシデントの項目だけを取り出す
const toIncident = (item: Record<string, unknown>): Incident => {
  const { incidentId, status, openedAt, alarmNames, resolvedAt, resolution, skipReason } =
    item as unknown as Incident;
  return compact({
    incidentId,
    status,
    openedAt,
    alarmNames,
    resolvedAt,
    resolution,
    skipReason,
  });
};

/** 読んだ後に、他の実行が書き換えた。読み直してやり直す */
export class ConflictError extends Error {
  constructor(options?: ErrorOptions) {
    super('incident was changed concurrently', options);
    this.name = 'ConflictError';
  }
}

const isConflict = (error: unknown): boolean =>
  error instanceof TransactionCanceledException &&
  (error.CancellationReasons ?? []).some(
    ({ Code }) => Code === 'ConditionalCheckFailed' || Code === 'TransactionConflict',
  );

export const createIncidentStore = ({
  client,
  tableName,
}: {
  client: DynamoDBDocumentClient;
  tableName: string;
}) => {
  const get = async (Key: Record<string, string>) => {
    const { Item } = await client.send(
      new GetCommand({ TableName: tableName, Key, ConsistentRead: true }),
    );
    return Item;
  };

  const historyItem = (incidentId: string, { alarmName, state, at }: AlarmEvent, now: Date) => ({
    pk: incidentPk(incidentId),
    sk: `ALARM#${at}#${alarmName}`,
    alarmName,
    state,
    at,
    expiresAt: expiresAt(now, RETENTION_DAYS),
  });

  // Put にすると、他の書き手が足した属性が消える
  const incidentUpdate = ({ incident, isNew }: Change, now: Date) => {
    const { incidentId, status, openedAt, alarmNames, resolvedAt, resolution, skipReason } =
      incident;
    const set = compact({
      incidentId,
      status,
      openedAt,
      alarmNames,
      resolvedAt,
      resolution,
      gsi1pk: INDEX_PARTITION,
      gsi1sk: `${openedAt}#${incidentId}`,
      expiresAt: expiresAt(now, RETENTION_DAYS),
      // 作成より後は、調査する側が更新する
      investigation: isNew ? (skipReason ? 'SKIPPED' : 'PENDING') : undefined,
      skipReason: isNew ? skipReason : undefined,
    });
    const remove = (['resolvedAt', 'resolution'] as const).filter(
      (name) => incident[name] === undefined,
    );
    const names = [...Object.keys(set), ...remove];
    return {
      TableName: tableName,
      Key: { pk: incidentPk(incidentId), sk: 'META' },
      UpdateExpression: [
        `SET ${Object.keys(set)
          .map((name) => `#${name} = :${name}`)
          .join(', ')}`,
        ...(remove.length ? [`REMOVE ${remove.map((name) => `#${name}`).join(', ')}`] : []),
      ].join(' '),
      ExpressionAttributeNames: Object.fromEntries(names.map((name) => [`#${name}`, name])),
      ExpressionAttributeValues: Object.fromEntries(
        Object.entries(set).map(([name, value]) => [`:${name}`, value]),
      ),
    };
  };

  return {
    async load(): Promise<{ latest?: Latest; investigationEnabled: boolean }> {
      const [latest, settings] = await Promise.all([get(latestKey), get(settingsKey)]);
      return {
        latest: latest && { incident: toIncident(latest), version: latest.version as number },
        investigationEnabled: settings?.enabled === true,
      };
    },

    async commit(change: Change, previousVersion: number | undefined, now: Date): Promise<void> {
      const incident = compact(change.incident);
      const condition =
        previousVersion === undefined
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : {
              ConditionExpression: '#version = :previous',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':previous': previousVersion },
            };
      const items = [
        ...change.history.map((event) => historyItem(incident.incidentId, event, now)),
        ...change.tasks.map((kind) => {
          const taskId = uuidv7();
          return {
            ...taskKey(taskId),
            taskId,
            kind,
            incident,
            createdAt: now.toISOString(),
            expiresAt: expiresAt(now, TASK_RETENTION_DAYS),
          };
        }),
      ];
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: tableName,
                  Item: { ...latestKey, ...incident, version: (previousVersion ?? 0) + 1 },
                  ...condition,
                },
              },
              { Update: incidentUpdate(change, now) },
              ...items.map((Item) => ({ Put: { TableName: tableName, Item } })),
            ],
          }),
        );
      } catch (error) {
        if (isConflict(error)) throw new ConflictError({ cause: error });
        throw error;
      }
    },

    async addHistory(incidentId: string, history: AlarmEvent, now: Date): Promise<void> {
      try {
        await client.send(
          new PutCommand({ TableName: tableName, Item: historyItem(incidentId, history, now) }),
        );
      } catch (error) {
        // 同じ item を書く transaction の途中だと失敗する
        if (error instanceof TransactionConflictException) {
          throw new ConflictError({ cause: error });
        }
        throw error;
      }
    },

    async listTasks(): Promise<Task[]> {
      const tasks: Task[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const { Items = [], LastEvaluatedKey } = await client.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': CONTROL, ':prefix': TASK_PREFIX },
            ConsistentRead: true,
            ExclusiveStartKey: startKey,
          }),
        );
        for (const { taskId, kind, incident, createdAt } of Items as Task[]) {
          tasks.push({ taskId, kind, incident, createdAt });
        }
        startKey = LastEvaluatedKey;
      } while (startKey);
      return tasks;
    },

    async claimTask(taskId: string, now: Date): Promise<boolean> {
      try {
        await client.send(
          new UpdateCommand({
            TableName: tableName,
            Key: taskKey(taskId),
            UpdateExpression: 'SET leaseUntil = :lease',
            ConditionExpression:
              'attribute_exists(pk) AND (attribute_not_exists(leaseUntil) OR leaseUntil < :now)',
            ExpressionAttributeValues: {
              ':lease': now.getTime() + LEASE_MS,
              ':now': now.getTime(),
            },
          }),
        );
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        throw error;
      }
    },

    async completeTask(taskId: string): Promise<void> {
      await client.send(new DeleteCommand({ TableName: tableName, Key: taskKey(taskId) }));
    },
  };
};

export type IncidentStore = ReturnType<typeof createIncidentStore>;
