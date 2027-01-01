import { ConflictError } from '@self-healing-bbs/incident-store';
import type { AlarmState, Task } from '@self-healing-bbs/incident-store';
import { createLogger } from '@self-healing-bbs/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import type { Alarm } from './alarms';
import { createHandler } from './handler';
import { createMemoryStore } from './test-support';

const NAMES = ['a', 'b', 'c', 'd', 'e'];
const START = Date.parse('2026-12-28T01:00:00.000Z');
const REASON = 'reason-of-alarm';
const MESSAGE = 'message-of-error';
const RECONCILE = { action: 'reconcile' };

const stateChange = (alarmName: string, value: AlarmState, previous: AlarmState = 'OK') => ({
  'detail-type': 'CloudWatch Alarm State Change',
  detail: {
    alarmName,
    state: { value, timestamp: '2026-12-28T01:00:00.000+0000', reason: REASON },
    previousState: { value: previous, reason: REASON },
  },
});

let output: ReturnType<typeof captureOutput>;
beforeEach(() => {
  output = captureOutput();
});
afterEach(() => vi.restoreAllMocks());

const setup = ({ connected = true } = {}) => {
  const memory = createMemoryStore();
  const alarms = new Map<string, Alarm>(
    NAMES.map((name) => [name, { state: 'OK', since: new Date(START - 3_600_000) }]),
  );
  const clock = { time: START + 1000 };
  const notify = vi.fn<(task: Task) => Promise<void>>(() => Promise.resolve());
  const startInvestigation = vi.fn<(task: Task) => Promise<void>>(() => Promise.resolve());
  const sleep = vi.fn(() => Promise.resolve());
  const handler = createHandler({
    store: memory.store,
    describeAlarms: () => Promise.resolve(new Map(alarms)),
    alarmNames: NAMES,
    logger: createLogger('test'),
    notify,
    startInvestigation: connected ? startInvestigation : undefined,
    now: () => new Date(clock.time),
    sleep,
  });
  const set = (name: string, state: AlarmState) =>
    alarms.set(name, { state, since: new Date(START) });
  // lease が切れるまで進める
  const later = () => {
    clock.time += 60_000;
  };
  const notified = () => notify.mock.calls.map(([task]) => task.kind);
  const events = () => output.entries().map(({ event }) => event);

  return {
    ...memory,
    alarms,
    handler,
    notify,
    notified,
    startInvestigation,
    sleep,
    set,
    later,
    events,
  };
};

test('5 個のアラームが同時に届いても、作成も調査の起動も 1 回', async () => {
  const { handler, set, incidents, history, notified, startInvestigation, tasks, sleep } = setup();
  for (const name of NAMES) set(name, 'ALARM');

  await Promise.all(NAMES.map((name) => handler(stateChange(name, 'ALARM'))));

  expect(incidents.size).toBe(1);
  expect([...incidents.values()][0]!.alarmNames).toEqual(NAMES);
  expect(history.size).toBe(5);
  expect(notified()).toEqual(['OPENED']);
  expect(startInvestigation).toHaveBeenCalledTimes(1);
  expect(tasks.size).toBe(0);
  expect(sleep).toHaveBeenCalled();
});

test('競合が 6 回続けば失敗する', async () => {
  const { handler, set, store, sleep, events } = setup();
  set('a', 'ALARM');
  const commit = vi.spyOn(store, 'commit').mockRejectedValue(new ConflictError());

  await expect(handler(stateChange('a', 'ALARM'))).rejects.toMatchObject({
    name: 'SafeError',
    cause: expect.any(ConflictError) as unknown,
  });

  expect(commit).toHaveBeenCalledTimes(6);
  expect(sleep).toHaveBeenCalledTimes(5);
  expect(events()).toEqual(['incident_handler_failed']);
});

test('履歴だけの書き込みが競合したら、やり直す', async () => {
  const { handler, set, store, sleep } = setup();
  set('a', 'ALARM');
  await handler(stateChange('a', 'ALARM'));
  const addHistory = vi.spyOn(store, 'addHistory').mockRejectedValueOnce(new ConflictError());

  await handler(stateChange('a', 'ALARM'));

  expect(addHistory).toHaveBeenCalledTimes(2);
  expect(sleep).toHaveBeenCalledTimes(1);
});

test('同じ event が 2 回届いても、何も増えない', async () => {
  const { handler, set, incidents, history, notified, startInvestigation } = setup();
  set('a', 'ALARM');

  await handler(stateChange('a', 'ALARM'));
  await handler(stateChange('a', 'ALARM'));

  expect(incidents.size).toBe(1);
  expect(history.size).toBe(1);
  expect(notified()).toEqual(['OPENED']);
  expect(startInvestigation).toHaveBeenCalledTimes(1);
});

test('通知に失敗したら例外にし、再実行で通知する', async () => {
  const { handler, set, later, incidents, notify, tasks, events } = setup();
  set('a', 'ALARM');
  notify.mockRejectedValueOnce(new Error(MESSAGE));

  await expect(handler(stateChange('a', 'ALARM'))).rejects.toThrow('1 tasks failed');
  expect(events()).toEqual(['incident_opened', 'task_failed']);
  later();
  await handler(stateChange('a', 'ALARM'));

  expect(incidents.size).toBe(1);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(tasks.size).toBe(0);
  expect(output.text()).not.toContain(MESSAGE);
  expect(output.text()).not.toContain(REASON);
});

test('確保した後で落ちた引き渡しは、lease が切れてから照合が行う', async () => {
  const { handler, set, later, store, tasks, notified } = setup();
  set('a', 'ALARM');
  vi.spyOn(store, 'completeTask').mockRejectedValueOnce(new Error(MESSAGE));
  await expect(handler(stateChange('a', 'ALARM'))).rejects.toThrow('1 tasks failed');

  await handler(RECONCILE);
  expect(tasks.size).toBe(1);
  later();
  await handler(RECONCILE);

  expect(tasks.size).toBe(0);
  // 少なくとも 1 回の引き渡し
  expect(notified()).toEqual(['OPENED', 'OPENED']);
});

test('調査の起動に失敗しても通知し、再実行で起動する', async () => {
  const { handler, set, later, startInvestigation, notified } = setup();
  set('a', 'ALARM');
  startInvestigation.mockRejectedValueOnce(new Error(MESSAGE));

  await expect(handler(stateChange('a', 'ALARM'))).rejects.toThrow('1 tasks failed');
  later();
  await handler(RECONCILE);
  later();
  await handler(RECONCILE);

  expect(notified()).toEqual(['OPENED']);
  expect(startInvestigation).toHaveBeenCalledTimes(2);
});

test('作成直後の INSUFFICIENT_DATA からの OK は無視するが、引き渡しは行う', async () => {
  const { handler, set, later, notify, incidents, history, events, tasks } = setup();
  set('a', 'ALARM');
  notify.mockRejectedValueOnce(new Error(MESSAGE));
  await expect(handler(RECONCILE)).rejects.toThrow();
  later();

  await handler(stateChange('a', 'OK', 'INSUFFICIENT_DATA'));

  expect(events()).toContain('alarm_ignored');
  expect(tasks.size).toBe(0);
  expect(incidents.size).toBe(1);
  expect(history.size).toBe(1);
});

describe('調査しない場合', () => {
  test.each([
    ['DISABLED', { connected: true, enabled: false }],
    ['DISABLED', { connected: false, enabled: false }],
    ['NOT_CONNECTED', { connected: false, enabled: true }],
  ])('%s にして、通知だけする', async (skipReason, { connected, enabled }) => {
    const { handler, set, state, incidents, notified, startInvestigation } = setup({ connected });
    state.investigationEnabled = enabled;
    set('a', 'ALARM');

    await handler(stateChange('a', 'ALARM'));

    expect([...incidents.values()][0]!.skipReason).toBe(skipReason);
    expect(notified()).toEqual(['OPENED']);
    expect(startInvestigation).not.toHaveBeenCalled();
  });

  test('起動先がないのに残っている依頼は、失敗にする', async () => {
    const { handler, tasks } = setup({ connected: false });
    const incident = { incidentId: 'x', status: 'OPEN' as const, openedAt: '', alarmNames: [] };
    tasks.set('1', { taskId: '1', kind: 'INVESTIGATE', incident, createdAt: '' });

    await expect(handler(stateChange('a', 'OK'))).rejects.toThrow('1 tasks failed');
    expect(tasks.size).toBe(1);
  });
});

test('監視が止められたら、照合で完了にする', async () => {
  const { handler, set, alarms, incidents, notified, events } = setup();
  set('a', 'ALARM');
  await handler(stateChange('a', 'ALARM'));
  alarms.clear();

  await handler(RECONCILE);

  expect([...incidents.values()][0]!.resolution).toBe('MONITORING_STOPPED');
  expect(notified()).toEqual(['OPENED', 'RESOLVED']);
  expect(events()).toContain('incident_resolved');
});

test('何も変わらない照合は log を出さない', async () => {
  const { handler } = setup();
  await handler(RECONCILE);
  expect(output.text()).toBe('');
});

test('失敗は 1 回だけ log に出し、例外の message は出さない', async () => {
  const { handler, store, events } = setup();
  vi.spyOn(store, 'load').mockRejectedValue(new Error(MESSAGE));

  await expect(handler(RECONCILE)).rejects.toMatchObject({
    name: 'SafeError',
    message: 'incident handler failed',
    cause: { message: MESSAGE },
  });

  expect(events()).toEqual(['incident_handler_failed']);
  expect(output.text()).not.toContain(MESSAGE);
});

test('月の費用の上限に達していれば、調査を依頼せず理由を残す', async () => {
  const { handler, set, state, incidents, startInvestigation, notified } = setup();
  state.monthlyLimitReached = true;
  set('a', 'ALARM');

  await handler(stateChange('a', 'ALARM'));

  expect([...incidents.values()][0]!.skipReason).toBe('MONTHLY_LIMIT');
  expect(startInvestigation).not.toHaveBeenCalled();
  expect(notified()).toEqual(['OPENED']);
});

test.each([
  ['無効', { investigationEnabled: false }, true, 'DISABLED'],
  ['起動先がない', {}, false, 'NOT_CONNECTED'],
])('%s は、月の上限より優先する', async (_, override, connected, reason) => {
  const { handler, set, state, incidents } = setup({ connected });
  Object.assign(state, { monthlyLimitReached: true }, override);
  set('a', 'ALARM');

  await handler(stateChange('a', 'ALARM'));

  expect([...incidents.values()][0]!.skipReason).toBe(reason);
});

test('放置された調査を FAILED にして log を出し、同じ実行で通知する', async () => {
  const { handler, set, incidents, abandoned, notified, events } = setup();
  set('a', 'ALARM');
  await handler(stateChange('a', 'ALARM'));
  const incidentId = [...incidents.keys()][0]!;
  abandoned.push({ incidentId, previous: 'PENDING' });

  await handler(RECONCILE);

  expect(notified()).toEqual(['OPENED', 'INVESTIGATION_FAILED']);
  expect(events()).toContain('investigation_abandoned');
  expect(output.entries().find(({ event }) => event === 'investigation_abandoned')).toMatchObject({
    level: 'ERROR',
    incidentId,
  });
});

test('放置された調査を確かめられなくても、引き渡しは続けて失敗にする', async () => {
  const { handler, set, store, notified } = setup();
  vi.spyOn(store, 'failAbandoned').mockRejectedValue(new Error('x'));
  set('a', 'ALARM');

  await expect(handler(stateChange('a', 'ALARM'))).rejects.toThrow('1 tasks failed');

  expect(notified()).toEqual(['OPENED']);
});
