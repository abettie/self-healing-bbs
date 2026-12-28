import type { AlarmEvent, AlarmState, Incident } from '@self-healing-bbs/incident-store';
import { describe, expect, test } from 'vitest';
import type { Alarm } from './alarms';
import { decide } from './decide';

const NAMES = ['a', 'b', 'c'];
const BASE = Date.parse('2026-12-28T01:00:00.000Z');
const MINUTE = 60_000;

const time = (minutes: number, ms = 0) => new Date(BASE + minutes * MINUTE + ms);
const iso = (minutes: number, ms = 0) => time(minutes, ms).toISOString();

/** 指定しないアラームは、ずっと OK。null は存在しない */
const alarms = (states: Record<string, [AlarmState, number, number?] | null> = {}) =>
  new Map<string, Alarm>(
    NAMES.flatMap((name): [string, Alarm][] => {
      const value = states[name] === undefined ? (['OK', -600] as const) : states[name];
      return value ? [[name, { state: value[0], since: time(value[1], value[2]) }]] : [];
    }),
  );

const fired = (alarmName: string, minutes: number): AlarmEvent => ({
  alarmName,
  state: 'ALARM',
  at: iso(minutes),
});

const recovered = (alarmName: string, minutes: number): AlarmEvent => ({
  alarmName,
  state: 'OK',
  at: iso(minutes),
});

const open: Incident = {
  incidentId: 'old',
  status: 'OPEN',
  openedAt: iso(-10),
  alarmNames: ['b'],
};

const resolved: Incident = {
  ...open,
  status: 'RESOLVED',
  resolvedAt: iso(0),
  resolution: 'RECOVERED',
};

const run = (input: Partial<Parameters<typeof decide>[0]>) =>
  decide({
    alarms: alarms(),
    alarmNames: NAMES,
    asOf: time(60),
    newId: () => 'new',
    ...input,
  });

describe('作成と集約', () => {
  test('発報でインシデントを作り、調査を依頼する', () => {
    expect(run({ event: fired('a', 1), alarms: alarms({ a: ['ALARM', 1] }) })).toEqual({
      change: {
        incident: { incidentId: 'new', status: 'OPEN', openedAt: iso(1), alarmNames: ['a'] },
        isNew: true,
        tasks: ['OPENED', 'INVESTIGATE'],
        history: [fired('a', 1)],
      },
    });
  });

  test.each(['DISABLED', 'NOT_CONNECTED'] as const)('%s なら調査を依頼しない', (skipReason) => {
    const { change } = run({
      event: fired('a', 1),
      alarms: alarms({ a: ['ALARM', 1] }),
      skipReason,
    });
    expect(change!.incident.skipReason).toBe(skipReason);
    expect(change!.tasks).toEqual(['OPENED']);
  });

  test('未解決があれば集約し、アラーム名は一覧の順にする', () => {
    const { change } = run({
      latest: open,
      event: fired('a', 1),
      alarms: alarms({ a: ['ALARM', 1], b: ['ALARM', -10] }),
    });
    expect(change).toEqual({
      incident: { ...open, alarmNames: ['a', 'b'] },
      isNew: false,
      tasks: [],
      history: [fired('a', 1)],
    });
  });

  test('変化がなければ、履歴だけを足す', () => {
    expect(
      run({ latest: open, event: fired('b', -10), alarms: alarms({ b: ['ALARM', -10] }) }),
    ).toEqual({ history: { incidentId: 'old', event: fired('b', -10) } });
  });

  test('何も起きていなければ何もしない', () => {
    expect(run({})).toEqual({});
    expect(run({ event: recovered('a', 1) })).toEqual({});
  });
});

describe('再発', () => {
  const reopen = (name: string, minutes: number, ms = 0) =>
    run({ latest: resolved, alarms: alarms({ [name]: ['ALARM', minutes, ms] }) }).change!;

  test.each([
    ['5 分以内の別のアラーム', 'a', 5],
    ['30 分以内の同じアラーム', 'b', 30],
  ])('%sは再開する', (_, name, minutes) => {
    const change = reopen(name, minutes);
    expect(change.isNew).toBe(false);
    expect(change.tasks).toEqual(['REOPENED']);
    expect(change.incident).toStrictEqual({
      incidentId: 'old',
      status: 'OPEN',
      openedAt: iso(-10),
      alarmNames: name === 'a' ? ['a', 'b'] : ['b'],
    });
    expect(change.history).toEqual([fired(name, minutes)]);
  });

  test.each([
    ['5 分を超えた別のアラーム', 'a', 5],
    ['30 分を超えた同じアラーム', 'b', 30],
  ])('%sは新しいインシデントにする', (_, name, minutes) => {
    const change = reopen(name, minutes, 1);
    expect(change.isNew).toBe(true);
    expect(change.incident).toMatchObject({
      incidentId: 'new',
      openedAt: iso(minutes, 1),
      alarmNames: [name],
    });
  });

  // 届くのが遅れた発報。アラームはその後に OK に戻っている
  const late = (minutes: number) =>
    run({ latest: resolved, event: fired('b', minutes), alarms: alarms({ b: ['OK', 0] }) });

  test.each([-1, 0])('完了より前の発報は、遅れて届いても再開しない（%i 分）', (minutes) => {
    expect(late(minutes)).toEqual({
      history: { incidentId: 'old', event: fired('b', minutes) },
    });
  });

  test('DescribeAlarms が古い発報より前の OK を返しても、再開しない', () => {
    expect(run({ latest: resolved, event: fired('b', -1) })).toEqual({
      history: { incidentId: 'old', event: fired('b', -1) },
    });
  });

  test('開始より前の event は、完了したインシデントに残さない', () => {
    expect(late(-11)).toEqual({});
  });
});

describe('回復と完了', () => {
  test('すべて OK なら回復にする', () => {
    expect(run({ latest: open, event: recovered('b', 1) })).toEqual({
      change: {
        incident: { ...open, status: 'RESOLVED', resolvedAt: iso(60), resolution: 'RECOVERED' },
        isNew: false,
        tasks: ['RESOLVED'],
        history: [recovered('b', 1)],
      },
    });
  });

  test.each([
    ['一部だけが OK', { a: ['ALARM', -10] as [AlarmState, number] }],
    ['INSUFFICIENT_DATA が残る', { c: ['INSUFFICIENT_DATA', 0] as [AlarmState, number] }],
    ['一部だけ存在しない', { c: null }],
  ])('%sなら未解決のまま', (_, states) => {
    const { change } = run({ latest: open, alarms: alarms(states) });
    expect(change?.incident.status ?? open.status).toBe('OPEN');
    expect(change?.tasks ?? []).toEqual([]);
  });

  test('すべて存在しなければ、監視の停止にする', () => {
    const { change } = run({ latest: open, alarms: new Map() });
    expect(change!.incident).toMatchObject({
      status: 'RESOLVED',
      resolution: 'MONITORING_STOPPED',
      resolvedAt: iso(60),
    });
    expect(change!.tasks).toEqual(['RESOLVED']);
  });

  test('OK が先に届いた後の ALARM は、作成と同時に完了にする', () => {
    const { change } = run({ event: fired('a', 1), alarms: alarms({ a: ['OK', 2] }) });
    expect(change!.incident).toMatchObject({ status: 'RESOLVED', openedAt: iso(1) });
    expect(change!.tasks).toEqual(['OPENED', 'INVESTIGATE', 'RESOLVED']);
  });

  test('DescribeAlarms が event より古ければ、event の状態を使う', () => {
    const { change } = run({ event: fired('a', 1) });
    expect(change!.incident.status).toBe('OPEN');

    const after = run({
      latest: open,
      event: recovered('b', 1),
      alarms: alarms({ b: ['ALARM', -10] }),
    });
    expect(after.change!.incident.status).toBe('RESOLVED');
  });
});

describe('照合', () => {
  test('発報中のアラームから作り、状態になった時刻を開始と履歴にする', () => {
    const { change } = run({ alarms: alarms({ a: ['ALARM', 3], c: ['ALARM', 2] }) });
    expect(change!.incident).toMatchObject({ openedAt: iso(2), alarmNames: ['a', 'c'] });
    expect(change!.history).toEqual([fired('a', 3), fired('c', 2)]);
  });

  test('すべて OK なら完了にする', () => {
    const { change } = run({ latest: open });
    expect(change!.incident.resolution).toBe('RECOVERED');
    expect(change!.history).toEqual([]);
  });
});
