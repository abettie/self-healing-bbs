import type { AlarmEvent, Change, Incident, SkipReason } from '@self-healing-bbs/incident-store';
import type { Alarm } from './alarms';

// 直前の完了から発報までがこれ以内なら、同じインシデントを再開する
const REOPEN_ANY_MS = 5 * 60_000;
const REOPEN_SAME_MS = 30 * 60_000;

export interface Decision {
  change?: Change;
  /** インシデントは変えずに、履歴だけを足す */
  history?: { incidentId: string; event: AlarmEvent };
}

export const decide = ({
  latest,
  event,
  alarms,
  alarmNames,
  asOf,
  skipReason,
  newId,
}: {
  latest?: Incident;
  event?: AlarmEvent;
  alarms: Map<string, Alarm>;
  alarmNames: string[];
  asOf: Date;
  skipReason?: SkipReason;
  newId: () => string;
}): Decision => {
  // 完了より前の発報は、遅れて届いた重複とみなす
  const stale =
    latest?.status === 'RESOLVED' &&
    !!event &&
    Date.parse(event.at) <= Date.parse(latest.resolvedAt!);
  const fired = event?.state === 'ALARM' && !stale ? event : undefined;

  // DescribeAlarms の結果が event より古ければ、event の状態を使う。古い発報は使わない
  const states = new Map(alarms);
  if (event && !(stale && event.state === 'ALARM')) {
    const current = states.get(event.alarmName);
    const at = new Date(event.at);
    if (current && current.since < at)
      states.set(event.alarmName, { state: event.state, since: at });
  }

  const active = alarmNames.flatMap((alarmName) => {
    const alarm = states.get(alarmName);
    return alarm?.state === 'ALARM' ? [{ alarmName, since: alarm.since }] : [];
  });
  const signals = new Set(active.map(({ alarmName }) => alarmName));
  if (fired) signals.add(fired.alarmName);

  const merge = (previous: string[]) => {
    const names = new Set([...previous, ...signals]);
    return [...alarmNames.filter((name) => names.delete(name)), ...names];
  };

  let incident = latest;
  let isNew = false;
  const tasks: Change['tasks'] = [];

  if (latest?.status === 'OPEN') {
    const names = merge(latest.alarmNames);
    if (names.length !== latest.alarmNames.length) incident = { ...latest, alarmNames: names };
  } else if (signals.size > 0) {
    const firedAt = Math.min(
      ...active.map(({ since }) => since.getTime()),
      ...(fired ? [Date.parse(fired.at)] : []),
    );
    const gap = latest ? firedAt - Date.parse(latest.resolvedAt!) : Infinity;
    const sameAlarm = latest?.alarmNames.some((name) => signals.has(name));
    if (latest && (gap <= REOPEN_ANY_MS || (gap <= REOPEN_SAME_MS && sameAlarm))) {
      incident = { ...latest, status: 'OPEN', alarmNames: merge(latest.alarmNames) };
      delete incident.resolvedAt;
      delete incident.resolution;
      tasks.push('REOPENED');
    } else {
      isNew = true;
      incident = {
        incidentId: newId(),
        status: 'OPEN',
        openedAt: new Date(firedAt).toISOString(),
        alarmNames: merge([]),
        ...(skipReason && { skipReason }),
      };
      tasks.push('OPENED');
      if (!skipReason) tasks.push('INVESTIGATE');
    }
  }

  if (incident?.status === 'OPEN') {
    const resolution = alarmNames.every((name) => states.get(name)?.state === 'OK')
      ? 'RECOVERED'
      : alarmNames.every((name) => !states.has(name))
        ? 'MONITORING_STOPPED'
        : undefined;
    if (resolution) {
      incident = { ...incident, status: 'RESOLVED', resolvedAt: asOf.toISOString(), resolution };
      tasks.push('RESOLVED');
    }
  }

  if (!incident) return {};

  // 変化のない完了済みのインシデントには、開始より前の event を残さない
  const changed = incident !== latest;
  const recorded =
    event && (changed || incident.status === 'OPEN' || event.at >= incident.openedAt)
      ? event
      : undefined;

  if (!changed) {
    return recorded ? { history: { incidentId: incident.incidentId, event: recorded } } : {};
  }

  const history: AlarmEvent[] = recorded ? [recorded] : [];
  const started = tasks.includes('OPENED') || tasks.includes('REOPENED');
  if (started && !fired) {
    for (const { alarmName, since } of active) {
      const at = since.toISOString();
      // 同じ key の item は、1 つの transaction に 2 回書けない
      if (recorded?.alarmName === alarmName && recorded.at === at) continue;
      history.push({ alarmName, state: 'ALARM', at });
    }
  }
  return { change: { incident, isNew, tasks, history } };
};
