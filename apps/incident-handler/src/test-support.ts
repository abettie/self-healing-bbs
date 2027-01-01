import { ConflictError } from '@self-healing-bbs/incident-store';
import type {
  AlarmEvent,
  Incident,
  IncidentStore,
  Latest,
  Task,
} from '@self-healing-bbs/incident-store';

// 各操作の間で、他の実行に順番を譲る
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** version と lease の条件を本物と同じにした、メモリ上の store。テストだけで使う。 */
export const createMemoryStore = () => {
  const incidents = new Map<string, Incident>();
  const history = new Map<string, AlarmEvent>();
  const tasks = new Map<string, Task & { leaseUntil?: number }>();
  const state: {
    latest?: Latest;
    investigationEnabled: boolean;
    monthlyLimitReached: boolean;
  } = { investigationEnabled: true, monthlyLimitReached: false };
  /** 次の failAbandoned が返す内容 */
  const abandoned: { incidentId: string; previous: 'PENDING' | 'RUNNING' }[] = [];
  let sequence = 0;

  const record = (incidentId: string, event: AlarmEvent) =>
    history.set(`${incidentId}#${event.at}#${event.alarmName}`, event);

  // incident-handler が使う操作だけを持つ
  const store: Pick<
    IncidentStore,
    'load' | 'commit' | 'addHistory' | 'listTasks' | 'claimTask' | 'completeTask' | 'failAbandoned'
  > = {
    async load() {
      await yieldTurn();
      return structuredClone(state);
    },
    async commit(change, previousVersion, now) {
      await yieldTurn();
      if (state.latest?.version !== previousVersion) throw new ConflictError();
      const incident = structuredClone(change.incident);
      state.latest = { incident, version: (previousVersion ?? 0) + 1 };
      incidents.set(incident.incidentId, incident);
      for (const event of change.history) record(incident.incidentId, event);
      for (const kind of change.tasks) {
        const taskId = String((sequence += 1)).padStart(4, '0');
        tasks.set(taskId, { taskId, kind, incident, createdAt: now.toISOString() });
      }
    },
    async addHistory(incidentId, event) {
      await yieldTurn();
      record(incidentId, event);
    },
    async listTasks() {
      await yieldTurn();
      return [...tasks.values()].map(({ taskId, kind, incident, createdAt }) =>
        structuredClone({ taskId, kind, incident, createdAt }),
      );
    },
    async claimTask(taskId, now) {
      await yieldTurn();
      const task = tasks.get(taskId);
      if (!task || (task.leaseUntil !== undefined && task.leaseUntil >= now.getTime()))
        return false;
      task.leaseUntil = now.getTime() + 45_000;
      return true;
    },
    async completeTask(taskId) {
      await yieldTurn();
      tasks.delete(taskId);
    },
    async failAbandoned(now) {
      await yieldTurn();
      const failed = abandoned.splice(0);
      for (const { incidentId, previous } of failed) {
        if (previous !== 'PENDING') continue;
        const taskId = String((sequence += 1)).padStart(4, '0');
        const incident = incidents.get(incidentId)!;
        tasks.set(taskId, {
          taskId,
          kind: 'INVESTIGATION_FAILED',
          incident,
          createdAt: now.toISOString(),
        });
      }
      return failed;
    },
  };

  return { store: store as IncidentStore, state, incidents, history, tasks, abandoned };
};
