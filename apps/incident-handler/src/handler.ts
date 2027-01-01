import { ConflictError } from '@self-healing-bbs/incident-store';
import type { AlarmEvent, IncidentStore, Task } from '@self-healing-bbs/incident-store';
import type { NotificationTask } from '@self-healing-bbs/notifier';
import { SafeError } from '@self-healing-bbs/shared';
import type { createLogger } from '@self-healing-bbs/shared';
import type { Context } from 'aws-lambda';
import { v7 as uuidv7 } from 'uuid';
import type { Alarm } from './alarms';
import { decide } from './decide';
import { parseInput } from './event';

const MAX_ATTEMPTS = 6;

const CHANGE_LOGS = {
  OPENED: ['incident_opened', 'Incident opened'],
  REOPENED: ['incident_reopened', 'Incident reopened'],
  RESOLVED: ['incident_resolved', 'Incident resolved'],
} as const;

export const createHandler = ({
  store,
  describeAlarms,
  alarmNames,
  logger,
  notify,
  startInvestigation,
  now = () => new Date(),
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  store: IncidentStore;
  describeAlarms: () => Promise<Map<string, Alarm>>;
  alarmNames: string[];
  logger: ReturnType<typeof createLogger>;
  notify: (task: NotificationTask) => Promise<void>;
  startInvestigation?: (task: Task) => Promise<void>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}) => {
  const attempt = async (event: AlarmEvent | undefined) => {
    const { latest, investigationEnabled, monthlyLimitReached } = await store.load(now());
    // この後に起きた変化を、完了の時刻より前にしない
    const asOf = now();
    const { change, history } = decide({
      latest: latest?.incident,
      event,
      alarms: await describeAlarms(),
      alarmNames,
      asOf,
      skipReason: !investigationEnabled
        ? 'DISABLED'
        : !startInvestigation
          ? 'NOT_CONNECTED'
          : monthlyLimitReached
            ? 'MONTHLY_LIMIT'
            : undefined,
      newId: uuidv7,
    });
    if (change) {
      await store.commit(change, latest?.version, now());
      const { incidentId, alarmNames, resolution, skipReason } = change.incident;
      for (const kind of change.tasks) {
        if (kind !== 'OPENED' && kind !== 'REOPENED' && kind !== 'RESOLVED') continue;
        const [name, message] = CHANGE_LOGS[kind];
        logger.info(message, { event: name, incidentId, alarmNames, resolution, skipReason });
      }
    } else if (history) {
      await store.addHistory(history.incidentId, history.event, now());
    }
  };

  const record = async (event: AlarmEvent | undefined) => {
    for (let count = 1; ; count += 1) {
      try {
        return await attempt(event);
      } catch (error) {
        if (!(error instanceof ConflictError) || count >= MAX_ATTEMPTS) throw error;
        await sleep(50 + Math.random() * 200);
      }
    }
  };

  const dispatch = async (task: Task) => {
    if (task.kind !== 'INVESTIGATE') return notify({ ...task, kind: task.kind });
    if (!startInvestigation) throw new SafeError('investigation is not connected');
    return startInvestigation(task);
  };

  // 失敗しても、引き渡しは続ける。失敗した数を返す
  const failAbandoned = async () => {
    try {
      for (const { incidentId, previous } of await store.failAbandoned(now())) {
        logger.error('Investigation abandoned', {
          event: 'investigation_abandoned',
          incidentId,
          previous,
        });
      }
      return 0;
    } catch (error) {
      logger.error('Abandoned investigations could not be checked', {
        event: 'investigation_abandon_failed',
        error,
      });
      return 1;
    }
  };

  // 1 つが失敗しても残りは続ける。失敗した数を返す
  const deliver = async () => {
    let failed = 0;
    for (const task of await store.listTasks()) {
      try {
        if (!(await store.claimTask(task.taskId, now()))) continue;
        await dispatch(task);
        await store.completeTask(task.taskId);
      } catch (error) {
        failed += 1;
        logger.error('Task failed', {
          event: 'task_failed',
          kind: task.kind,
          incidentId: task.incident.incidentId,
          error,
        });
      }
    }
    return failed;
  };

  return async (input: unknown, context?: Context): Promise<void> => {
    if (context) logger.addContext(context);
    let failed: number;
    try {
      const parsed = parseInput(input, alarmNames);
      if (parsed.type === 'ignored') {
        const { alarmName, state } = parsed;
        logger.info('Alarm ignored', { event: 'alarm_ignored', alarmName, state });
      } else {
        await record(parsed.type === 'alarm' ? parsed.event : undefined);
      }
      // ここで作る通知の依頼を、同じ実行で引き渡す
      failed = await failAbandoned();
      failed += await deliver();
    } catch (error) {
      logger.error('Incident handler failed', { event: 'incident_handler_failed', error });
      // runtime は例外の message を出すので、ARN などを含みうるものは包み直す
      if (error instanceof SafeError) throw error;
      throw new SafeError('incident handler failed', { cause: error });
    }
    // 再試行とアラームにつなげる。log は task ごとに出している
    if (failed > 0) throw new SafeError(`${failed} tasks failed`);
  };
};
