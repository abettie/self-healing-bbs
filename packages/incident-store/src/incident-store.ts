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
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { v7 as uuidv7 } from 'uuid';
import {
  INVESTIGATION_BUDGET_MICRO_USD,
  isMonthlyLimitReached,
  MONTHLY_BUDGET_MICRO_USD,
  usageMonth,
} from './budget';
import type {
  AlarmEvent,
  Change,
  Incident,
  InvestigationLimit,
  InvestigationReport,
  InvestigationStatus,
  InvestigationStep,
  Latest,
  SkipReason,
  Task,
  TaskKind,
} from './types';

const INDEX_PARTITION = 'INCIDENTS';
const CONTROL = 'CONTROL';
const TASK_PREFIX = 'TASK#';
const LEASE_MS = 45_000;
const DAY_SECONDS = 24 * 60 * 60;
const RETENTION_DAYS = 90;
const TASK_RETENTION_DAYS = 1;
const ACTIVE_PREFIX = 'ACTIVE#';
const ACTIVE_RETENTION_DAYS = 7;
const INVESTIGATION_DEADLINE_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5;

const latestKey = { pk: CONTROL, sk: 'LATEST' };
const settingsKey = { pk: CONTROL, sk: 'SETTINGS' };
const taskKey = (taskId: string) => ({ pk: CONTROL, sk: `${TASK_PREFIX}${taskId}` });
const incidentPk = (incidentId: string) => `INC#${incidentId}`;
const metaKey = (incidentId: string) => ({ pk: incidentPk(incidentId), sk: 'META' });
const activeKey = (incidentId: string) => ({ pk: CONTROL, sk: `${ACTIVE_PREFIX}${incidentId}` });
const usageKey = (month: string) => ({ pk: CONTROL, sk: `USAGE#${month}` });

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

const cancellationCodes = (error: unknown): (string | undefined)[] =>
  error instanceof TransactionCanceledException
    ? (error.CancellationReasons ?? []).map(({ Code }) => Code)
    : [];

const isConflict = (error: unknown): boolean =>
  cancellationCodes(error).some(
    (code) => code === 'ConditionalCheckFailed' || code === 'TransactionConflict',
  );

const taskItem = (kind: TaskKind, incident: Incident, now: Date) => {
  const taskId = uuidv7();
  return {
    ...taskKey(taskId),
    taskId,
    kind,
    incident,
    createdAt: now.toISOString(),
    expiresAt: expiresAt(now, TASK_RETENTION_DAYS),
  };
};

const activeItem = (incidentId: string, now: Date) => ({
  ...activeKey(incidentId),
  incidentId,
  deadline: now.getTime() + INVESTIGATION_DEADLINE_MS,
  expiresAt: expiresAt(now, ACTIVE_RETENTION_DAYS),
});

// 他の属性を消さないように、指定した属性だけを書く
const setAttributes = (values: Record<string, unknown>) => {
  const set = compact(values);
  const names = Object.keys(set);
  return {
    UpdateExpression: `SET ${names.map((name) => `#${name} = :${name}`).join(', ')}`,
    ExpressionAttributeNames: Object.fromEntries(names.map((name) => [`#${name}`, name])),
    ExpressionAttributeValues: Object.fromEntries(
      Object.entries(set).map(([name, value]) => [`:${name}`, value]),
    ),
  };
};

export type StartResult = 'STARTED' | 'DUPLICATE' | 'MONTHLY_LIMIT';

export const createIncidentStore = ({
  client,
  tableName,
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  client: DynamoDBDocumentClient;
  tableName: string;
  sleep?: (ms: number) => Promise<void>;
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

  type TransactItems = NonNullable<TransactWriteCommandInput['TransactItems']>;

  // 他の transaction との競合は、何も書かれていないのでやり直す
  const transact = async (TransactItems: TransactItems): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await client.send(new TransactWriteCommand({ TransactItems }));
        return;
      } catch (error) {
        const codes = cancellationCodes(error);
        const retryable =
          codes.includes('TransactionConflict') && !codes.includes('ConditionalCheckFailed');
        if (!retryable || attempt >= MAX_ATTEMPTS) throw error;
        await sleep(attempt * 50 + Math.random() * 100);
      }
    }
  };

  const queryControl = async (prefix: string) => {
    const items: Record<string, unknown>[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const { Items = [], LastEvaluatedKey } = await client.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': CONTROL, ':prefix': prefix },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...Items);
      startKey = LastEvaluatedKey;
    } while (startKey);
    return items;
  };

  // META の開始と、月の費用の予約と、期限の記録は、まとめて成否が決まる
  const start = async (
    incidentId: string,
    meta: TransactItems[number],
    now: Date,
  ): Promise<StartResult> => {
    try {
      await transact([
        meta,
        {
          Update: {
            TableName: tableName,
            Key: usageKey(usageMonth(now)),
            UpdateExpression: 'ADD spentMicroUsd :reserve',
            ConditionExpression:
              'attribute_not_exists(spentMicroUsd) OR spentMicroUsd <= :available',
            ExpressionAttributeValues: {
              ':reserve': INVESTIGATION_BUDGET_MICRO_USD,
              ':available': MONTHLY_BUDGET_MICRO_USD - INVESTIGATION_BUDGET_MICRO_USD,
            },
          },
        },
        { Put: { TableName: tableName, Item: activeItem(incidentId, now) } },
      ]);
      return 'STARTED';
    } catch (error) {
      const [metaCode, usageCode] = cancellationCodes(error);
      if (metaCode === 'ConditionalCheckFailed') return 'DUPLICATE';
      if (usageCode === 'ConditionalCheckFailed') return 'MONTHLY_LIMIT';
      if (isConflict(error)) throw new ConflictError({ cause: error });
      throw error;
    }
  };

  const metaUpdate = (
    incidentId: string,
    values: Record<string, unknown>,
    previous: InvestigationStatus,
  ) => {
    const update = setAttributes(values);
    return {
      TableName: tableName,
      Key: metaKey(incidentId),
      UpdateExpression: update.UpdateExpression,
      ConditionExpression: '#investigation = :previous',
      ExpressionAttributeNames: update.ExpressionAttributeNames,
      ExpressionAttributeValues: {
        ...update.ExpressionAttributeValues,
        ':previous': previous,
      },
    };
  };

  return {
    async load(
      now: Date,
    ): Promise<{ latest?: Latest; investigationEnabled: boolean; monthlyLimitReached: boolean }> {
      const [latest, settings, usage] = await Promise.all([
        get(latestKey),
        get(settingsKey),
        get(usageKey(usageMonth(now))),
      ]);
      return {
        latest: latest && { incident: toIncident(latest), version: latest.version as number },
        investigationEnabled: settings?.enabled === true,
        monthlyLimitReached: isMonthlyLimitReached((usage?.spentMicroUsd as number) ?? 0),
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
        ...change.tasks.map((kind) => taskItem(kind, incident, now)),
        // 調査が始まらないまま放置されないように、期限を残す
        ...(change.isNew && !incident.skipReason ? [activeItem(incident.incidentId, now)] : []),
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
      const items = (await queryControl(TASK_PREFIX)) as unknown as Task[];
      return items.map(({ taskId, kind, incident, createdAt }) => ({
        taskId,
        kind,
        incident,
        createdAt,
      }));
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

    /** 期限を過ぎても終わっていない調査を FAILED にする */
    async failAbandoned(
      now: Date,
    ): Promise<{ incidentId: string; previous: 'PENDING' | 'RUNNING' }[]> {
      const failed: { incidentId: string; previous: 'PENDING' | 'RUNNING' }[] = [];
      for (const active of await queryControl(ACTIVE_PREFIX)) {
        const { incidentId, deadline } = active as { incidentId: string; deadline: number };
        if (deadline >= now.getTime()) continue;
        const meta = await get(metaKey(incidentId));
        const previous = meta?.investigation as InvestigationStatus | undefined;
        if (!meta || (previous !== 'PENDING' && previous !== 'RUNNING')) {
          await client.send(
            new DeleteCommand({ TableName: tableName, Key: activeKey(incidentId) }),
          );
          continue;
        }
        const update = metaUpdate(
          incidentId,
          {
            investigation: 'FAILED',
            failureReason: 'ABANDONED',
            investigationFinishedAt: now.toISOString(),
          },
          previous,
        );
        try {
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                { Update: update },
                {
                  Delete: {
                    TableName: tableName,
                    Key: activeKey(incidentId),
                    // 読んだ後に始まった調査の期限は消さない
                    ConditionExpression: 'deadline = :deadline',
                    ExpressionAttributeValues: { ':deadline': deadline },
                  },
                },
                // RUNNING の失敗は、investigator のアラームが知らせる
                ...(previous === 'PENDING'
                  ? [
                      {
                        Put: {
                          TableName: tableName,
                          Item: taskItem('INVESTIGATION_FAILED', toIncident(meta), now),
                        },
                      },
                    ]
                  : []),
              ],
            }),
          );
        } catch (error) {
          // 他の実行が先に書き換えた。必要なら次の照合で扱う
          if (isConflict(error)) continue;
          throw error;
        }
        failed.push({ incidentId, previous });
      }
      return failed;
    },

    async loadInvestigation(incidentId: string): Promise<
      | {
          incident: Incident;
          investigation: InvestigationStatus;
          investigationEnabled: boolean;
        }
      | undefined
    > {
      const [meta, settings] = await Promise.all([get(metaKey(incidentId)), get(settingsKey)]);
      if (!meta) return undefined;
      return {
        incident: toIncident(meta),
        investigation: meta.investigation as InvestigationStatus,
        investigationEnabled: settings?.enabled === true,
      };
    },

    async startInvestigation({
      incidentId,
      model,
      now,
    }: {
      incidentId: string;
      model: string;
      now: Date;
    }): Promise<StartResult> {
      const update = metaUpdate(
        incidentId,
        { investigation: 'RUNNING', model, investigationStartedAt: now.toISOString() },
        'PENDING',
      );
      return start(incidentId, { Update: update }, now);
    },

    /** 手動の確認。LATEST は変えないので、集約や再発の判定に影響しない */
    async startManual({
      incidentId,
      model,
      now,
    }: {
      incidentId: string;
      model: string;
      now: Date;
    }): Promise<StartResult> {
      const at = now.toISOString();
      const item = {
        ...metaKey(incidentId),
        incidentId,
        status: 'RESOLVED',
        openedAt: at,
        resolvedAt: at,
        alarmNames: [],
        trigger: 'MANUAL',
        investigation: 'RUNNING',
        model,
        investigationStartedAt: at,
        gsi1pk: INDEX_PARTITION,
        gsi1sk: `${at}#${incidentId}`,
        expiresAt: expiresAt(now, RETENTION_DAYS),
      };
      return start(
        incidentId,
        {
          Put: {
            TableName: tableName,
            Item: item,
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
        now,
      );
    },

    /** すでに PENDING でなければ、何も書かずに false を返す */
    async skipInvestigation({
      incident,
      reason,
      now,
    }: {
      incident: Incident;
      reason: SkipReason;
      now: Date;
    }): Promise<boolean> {
      const { incidentId } = incident;
      const update = metaUpdate(
        incidentId,
        { investigation: 'SKIPPED', skipReason: reason },
        'PENDING',
      );
      try {
        await transact([
          { Update: update },
          { Delete: { TableName: tableName, Key: activeKey(incidentId) } },
          {
            Put: {
              TableName: tableName,
              Item: taskItem(
                'INVESTIGATION_SKIPPED',
                compact({ ...incident, skipReason: reason }),
                now,
              ),
            },
          },
        ]);
        return true;
      } catch (error) {
        if (cancellationCodes(error)[0] === 'ConditionalCheckFailed') return false;
        if (isConflict(error)) throw new ConflictError({ cause: error });
        throw error;
      }
    },

    async addSteps(
      incidentId: string,
      firstNumber: number,
      steps: InvestigationStep[],
      now: Date,
    ): Promise<void> {
      for (const [index, step] of steps.entries()) {
        await client.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              pk: incidentPk(incidentId),
              sk: `STEP#${String(firstNumber + index).padStart(4, '0')}`,
              ...step,
              expiresAt: expiresAt(now, RETENTION_DAYS),
            },
          }),
        );
      }
    },

    /** 報告、状態、費用の精算をまとめて書く。startedAt は予約した月を決める */
    async finishInvestigation({
      incidentId,
      startedAt,
      outcome,
      costMicroUsd,
      limit,
      failureReason,
      report,
      now,
    }: {
      incidentId: string;
      startedAt: Date;
      outcome: 'COMPLETED' | 'PARTIAL' | 'FAILED';
      costMicroUsd: number;
      limit?: InvestigationLimit;
      failureReason?: string;
      report?: InvestigationReport;
      now: Date;
    }): Promise<void> {
      const update = metaUpdate(
        incidentId,
        {
          investigation: outcome,
          costUsd: costMicroUsd / 1_000_000,
          limit,
          failureReason,
          investigationFinishedAt: now.toISOString(),
        },
        'RUNNING',
      );
      try {
        await transact([
          { Update: update },
          ...(report
            ? [
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      pk: incidentPk(incidentId),
                      sk: 'REPORT',
                      ...report,
                      expiresAt: expiresAt(now, RETENTION_DAYS),
                    },
                  },
                },
              ]
            : []),
          {
            Update: {
              TableName: tableName,
              Key: usageKey(usageMonth(startedAt)),
              UpdateExpression: 'ADD spentMicroUsd :difference',
              ExpressionAttributeValues: {
                ':difference': costMicroUsd - INVESTIGATION_BUDGET_MICRO_USD,
              },
            },
          },
          { Delete: { TableName: tableName, Key: activeKey(incidentId) } },
        ]);
      } catch (error) {
        if (isConflict(error)) throw new ConflictError({ cause: error });
        throw error;
      }
    },
  };
};

export type IncidentStore = ReturnType<typeof createIncidentStore>;
