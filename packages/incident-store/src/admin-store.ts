import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient, QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { SafeError } from '@self-healing-bbs/shared';
import {
  INVESTIGATION_BUDGET_MICRO_USD,
  isMonthlyLimitReached,
  MONTHLY_BUDGET_MICRO_USD,
  usageMonth,
} from './budget';
import { ConflictError } from './incident-store';
import { compact, toIncident } from './items';
import { INDEX_PARTITION, incidentPk, metaKey, settingsKey, usageKey } from './keys';
import type {
  AlarmEvent,
  IncidentDetail,
  IncidentRecord,
  InvestigationControl,
  InvestigationReport,
  InvestigationSetting,
  NumberedStep,
} from './types';

const INCIDENTS_PER_PAGE = 20;
const STEPS_PER_PAGE = 20;
const MAX_ALARM_EVENTS = 100;
const STEP_PREFIX = 'STEP#';
const MICRO = 1_000_000;

/** 一覧の続きの位置 */
export interface IncidentPosition {
  openedAt: string;
  incidentId: string;
}

type Item = Record<string, unknown>;

const stepSk = (number: number) => `${STEP_PREFIX}${String(number).padStart(4, '0')}`;

// 応答の項目は、明示して写す
const toRecord = (item: Item): IncidentRecord => {
  const {
    trigger,
    investigation,
    model,
    investigationStartedAt,
    investigationFinishedAt,
    costUsd,
    limit,
    failureReason,
  } = item as unknown as IncidentRecord;
  return compact({
    ...toIncident(item),
    trigger: trigger ?? 'ALARM',
    investigation,
    model,
    investigationStartedAt,
    investigationFinishedAt,
    costUsd,
    limit,
    failureReason,
  });
};

const toAlarmEvent = (item: Item): AlarmEvent => {
  const { alarmName, state, at } = item as unknown as AlarmEvent;
  return { alarmName, state, at };
};

const toReport = (item: Item): InvestigationReport => {
  const {
    verdict,
    confidence,
    summary,
    impact,
    cause,
    evidence,
    actions,
    checked,
    unresolved,
    suspicious_instructions,
    sanitized,
  } = item as unknown as InvestigationReport;
  return {
    verdict,
    confidence,
    summary,
    impact,
    cause,
    evidence,
    actions,
    checked,
    unresolved,
    suspicious_instructions,
    sanitized,
  };
};

const toStep = (item: Item): NumberedStep => {
  const { sk, tool, input, output, isError, startedAt, durationMs } = item as unknown as Omit<
    NumberedStep,
    'number'
  > & { sk: string };
  return {
    number: Number(sk.slice(STEP_PREFIX.length)),
    tool,
    input,
    output,
    isError,
    startedAt,
    durationMs,
  };
};

const toSetting = (item: Item | undefined): InvestigationSetting => ({
  enabled: item?.enabled === true,
  version: (item?.version as number | undefined) ?? null,
  updatedAt: (item?.updatedAt as string | undefined) ?? null,
  updatedBy: (item?.updatedBy as string | undefined) ?? null,
});

/** 管理 API が使う読み書き。書くのは、自動調査の設定だけ */
export const createIncidentAdminStore = ({
  client,
  tableName,
}: {
  client: DynamoDBDocumentClient;
  tableName: string | undefined;
}) => {
  const table = () => {
    if (!tableName) throw new SafeError('INCIDENTS_TABLE_NAME is not set');
    return tableName;
  };

  const get = async (Key: Record<string, string>) => {
    const { Item } = await client.send(
      new GetCommand({ TableName: table(), Key, ConsistentRead: true }),
    );
    return Item;
  };

  const queryIncident = async (
    incidentId: string,
    prefix: string,
    options: Pick<QueryCommandInput, 'Limit' | 'ScanIndexForward' | 'ExclusiveStartKey'>,
  ) =>
    client.send(
      new QueryCommand({
        TableName: table(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': incidentPk(incidentId), ':prefix': prefix },
        ...options,
      }),
    );

  return {
    async listIncidents(startAfter?: IncidentPosition) {
      const { Items = [], LastEvaluatedKey } = await client.send(
        new QueryCommand({
          TableName: table(),
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :pk',
          ExpressionAttributeValues: { ':pk': INDEX_PARTITION },
          ScanIndexForward: false,
          Limit: INCIDENTS_PER_PAGE,
          ExclusiveStartKey: startAfter && {
            ...metaKey(startAfter.incidentId),
            gsi1pk: INDEX_PARTITION,
            gsi1sk: `${startAfter.openedAt}#${startAfter.incidentId}`,
          },
        }),
      );
      let next: IncidentPosition | null = null;
      if (LastEvaluatedKey) {
        const [openedAt, incidentId] = (LastEvaluatedKey.gsi1sk as string).split('#');
        next = { openedAt: openedAt!, incidentId: incidentId! };
      }
      return { incidents: Items.map(toRecord), next };
    },

    async getIncident(incidentId: string): Promise<IncidentDetail | undefined> {
      const [meta, report, history] = await Promise.all([
        get(metaKey(incidentId)),
        get({ pk: incidentPk(incidentId), sk: 'REPORT' }),
        queryIncident(incidentId, 'ALARM#', { ScanIndexForward: false, Limit: MAX_ALARM_EVENTS }),
      ]);
      if (!meta) return undefined;
      return {
        incident: toRecord(meta),
        alarmEvents: (history.Items ?? []).map(toAlarmEvent).reverse(),
        alarmEventsTruncated: history.LastEvaluatedKey !== undefined,
        report: report ? toReport(report) : null,
      };
    },

    // 1 件が大きいので、Lambda の応答の上限（6 MB）に収まるように分ける
    async listSteps(incidentId: string, afterNumber?: number) {
      const { Items = [], LastEvaluatedKey } = await queryIncident(incidentId, STEP_PREFIX, {
        Limit: STEPS_PER_PAGE,
        ExclusiveStartKey:
          afterNumber === undefined
            ? undefined
            : { pk: incidentPk(incidentId), sk: stepSk(afterNumber) },
      });
      return {
        steps: Items.map(toStep),
        next: LastEvaluatedKey
          ? Number((LastEvaluatedKey.sk as string).slice(STEP_PREFIX.length))
          : null,
      };
    },

    async getControl(now: Date): Promise<InvestigationControl> {
      const month = usageMonth(now);
      const [settings, usage] = await Promise.all([get(settingsKey), get(usageKey(month))]);
      const spent = (usage?.spentMicroUsd as number | undefined) ?? 0;
      return {
        setting: toSetting(settings),
        usage: {
          month,
          spentUsd: spent / MICRO,
          limitUsd: MONTHLY_BUDGET_MICRO_USD / MICRO,
          perInvestigationUsd: INVESTIGATION_BUDGET_MICRO_USD / MICRO,
          limitReached: isMonthlyLimitReached(spent),
        },
      };
    },

    async setInvestigationEnabled({
      enabled,
      expectedVersion,
      updatedBy,
      now,
    }: {
      enabled: boolean;
      expectedVersion: number | null;
      updatedBy: string;
      now: Date;
    }): Promise<InvestigationSetting> {
      // 止める操作は必ず通すので、条件は有効にするときだけ付ける
      const expected = enabled ? expectedVersion : undefined;
      try {
        const { Attributes } = await client.send(
          new UpdateCommand({
            TableName: table(),
            Key: settingsKey,
            UpdateExpression:
              'SET #enabled = :enabled, #version = if_not_exists(#version, :zero) + :one, #updatedAt = :updatedAt, #updatedBy = :updatedBy',
            ConditionExpression:
              expected === undefined
                ? undefined
                : expected === null
                  ? 'attribute_not_exists(#version)'
                  : '#version = :expected',
            ExpressionAttributeNames: {
              '#enabled': 'enabled',
              '#version': 'version',
              '#updatedAt': 'updatedAt',
              '#updatedBy': 'updatedBy',
            },
            ExpressionAttributeValues: {
              ':enabled': enabled,
              ':zero': 0,
              ':one': 1,
              ':updatedAt': now.toISOString(),
              ':updatedBy': updatedBy,
              ...(typeof expected === 'number' && { ':expected': expected }),
            },
            ReturnValues: 'ALL_NEW',
          }),
        );
        return toSetting(Attributes);
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) {
          throw new ConflictError({ cause: error });
        }
        throw error;
      }
    },
  };
};

export type IncidentAdminStore = ReturnType<typeof createIncidentAdminStore>;
