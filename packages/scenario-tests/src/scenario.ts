// シナリオに共通の流れと検査
import type {
  IncidentDetail,
  IncidentPage,
  InvestigationControl,
  StepPage,
} from '@self-healing-bbs/incident-store';
import { expect, vi } from 'vitest';
import type { Seen, Turn } from './claude';
import { INCIDENTS_TABLE, INVESTIGATOR_ARN, TOPIC_ARN, arn } from './state';
import type { Recorded } from './state';
import { MINUTE } from './world';
import type { World } from './world';

export const dispose = () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
};

const READ = /^[a-z0-9-]+:(Get|GET|List|Describe|Filter|Lookup|Query|AssumeRole)/;
const TABLE_ARN = arn('dynamodb', `table/${INCIDENTS_TABLE}`);

const writesIncidents = ({ action, resource }: Recorded) =>
  /^dynamodb:(PutItem|UpdateItem|DeleteItem)$/.test(action) && resource === TABLE_ARN;
const publishes = ({ action, resource }: Recorded) =>
  action === 'sns:Publish' && resource === TOPIC_ARN;

// 主体ごとの、許してよい更新。読み取り専用 role には 1 つもない
const EXPECTED: Record<string, (record: Recorded) => boolean> = {
  'shbbs-incident-handler': (record) =>
    writesIncidents(record) ||
    publishes(record) ||
    (record.action === 'lambda:InvokeFunction' && record.resource === INVESTIGATOR_ARN),
  'shbbs-investigator': (record) => writesIncidents(record) || publishes(record),
  'shbbs-investigation': () => false,
  'shbbs-ops-api': (record) =>
    writesIncidents(record) &&
    record.action === 'dynamodb:UpdateItem' &&
    String(record.context['dynamodb:LeadingKeys']) === 'SETTINGS',
};

export const expectNoUpdates = (world: World) => {
  const unexpected = world.state.records.filter((record) => {
    const expected = EXPECTED[record.principal];
    return record.denied || !expected || (!READ.test(record.action) && !expected(record));
  });
  expect(
    unexpected.map(({ principal, action, resource }) => ({ principal, action, resource })),
  ).toEqual([]);
  // mock が知らない要求と、Claude への要求の検査
  expect(world.state.faults.filter(({ principal }) => principal === 'mock')).toEqual([]);
  expect(world.claude.violations).toEqual([]);
};

export const enableInvestigation = (world: World) =>
  world.api('PUT', '/api/ops/investigation', { body: { enabled: true, version: null } });

export const control = async (world: World) =>
  (await world.api('GET', '/api/ops/investigation')) as InvestigationControl;

export const readIncident = async (world: World) => {
  const { incidents } = (await world.api('GET', '/api/ops/incidents')) as IncidentPage;
  expect(incidents).toHaveLength(1);
  const path = `/api/ops/incidents/${incidents[0]!.incidentId}`;
  const detail = (await world.api('GET', path)) as IncidentDetail;
  const { steps, nextCursor } = (await world.api('GET', `${path}/steps`)) as StepPage;
  expect(nextCursor).toBeNull();
  return { ...detail, steps };
};

export const titles = (world: World) => world.state.notifications.map(({ title }) => title);

export const TITLE = {
  opened: ':rotating_light: 障害を検知しました',
  report: ':mag: 調査結果が出ました',
  resolved: ':white_check_mark: 障害から回復しました',
};

// --- 台本 ---

const openedAt = (seen: Seen) => {
  const found = /検知した時刻: (\S+)（UTC）/.exec(seen.first)?.[1];
  if (!found) throw new Error('検知した時刻がない');
  return Date.parse(found);
};

const since = (seen: Seen, minutes: number) => ({
  start_time: new Date(openedAt(seen) - minutes * MINUTE).toISOString(),
  end_time: null,
});

export const call = {
  alarms: (): [string, object] => ['get_alarms', {}],
  metrics: (seen: Seen, ...metrics: string[]): [string, object] => [
    'get_metrics',
    { metrics, ...since(seen, 30) },
  ],
  logs: (seen: Seen, source: 'bbs_api' | 'bbs_api_access' | 'probe'): [string, object] => [
    'search_logs',
    {
      source,
      ...since(seen, 30),
      filter: 'errors',
      request_id: null,
      order: 'oldest_first',
      limit: 20,
    },
  ],
  changes: (seen: Seen, area: string): [string, object] => [
    'list_config_changes',
    { area, ...since(seen, 60) },
  ],
};

/** 値が得られなければ、台本を失敗させる */
export const must = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw new Error(`得られない値: ${what}`);
  return value;
};

export interface LogEntry {
  time: string;
  event?: string;
  errorName?: string;
  operation?: string;
  status?: string;
  routeKey?: string;
  path?: string;
  integrationError?: string;
  error?: { name?: string; message?: string; stack?: string[] };
  input?: { fields?: Record<string, { utf16Length?: number; characters?: string[] }> };
}

export const logEvents = (seen: Seen, source: string) =>
  seen.data('search_logs', { source }).events as LogEntry[];

export const series = (seen: Seen, name: string) =>
  must(
    (seen.data('get_metrics').series as { name: string; total: number }[]).find(
      (item) => item.name === name,
    ),
    name,
  );

export interface ConfigChange {
  time: string;
  event_name: string;
  via: string;
  parameters: Record<string, unknown>;
}

export const configChange = (seen: Seen, eventName: string) =>
  must(
    (seen.data('list_config_changes').events as ConfigChange[]).find(
      (event) => event.event_name === eventName,
    ),
    eventName,
  );

export const report = (override: object) => ({
  verdict: 'cause_identified',
  confidence: 'high',
  summary: '掲示板の API でエラーが発生しています',
  impact: '掲示板を利用できません',
  cause: '特定していません',
  evidence: [{ tool: 'get_alarms', fact: 'アラームの状態を確かめた' }],
  actions: [],
  checked: 'アラーム、metric、log',
  unresolved: 'なし',
  suspicious_instructions: false,
  ...override,
});

export const action = (
  kind: string,
  detail: string,
  target: string | null = null,
  value: string | null = null,
) => ({ kind, target, value, detail });

// --- 共通の流れ ---

interface Scenario {
  inject: () => void;
  alarms: string[];
  restore: () => void;
  script: Turn[];
  /** 障害の間の、利用者の操作 */
  use?: () => Promise<unknown>;
  probeFails?: boolean;
  /** 回復を、調査の途中に台本から起こす */
  recoversDuringInvestigation?: boolean;
}

export const recover = async (world: World, restore: () => void, alarms: string[]) => {
  restore();
  world.advance(MINUTE);
  expect(await world.probe()).toBe(true);
  await world.alarms(alarms, 'OK');
};

export const runIncident = async (world: World, scenario: Scenario) => {
  const { inject, alarms, restore, script, use, probeFails = true } = scenario;
  await enableInvestigation(world);
  expect(await world.probe()).toBe(true);
  world.advance(MINUTE);
  inject();
  world.advance(MINUTE);
  expect(await world.probe()).toBe(!probeFails);
  await use?.();
  world.advance(MINUTE);
  await world.alarms(alarms, 'ALARM');
  expect(titles(world)).toEqual([TITLE.opened]);

  world.claude.script = script;
  expect(await world.runQueued()).toMatchObject([{ outcome: 'COMPLETED' }]);
  if (!scenario.recoversDuringInvestigation) await recover(world, restore, alarms);

  const found = await readIncident(world);
  expect(found.incident).toMatchObject({
    status: 'RESOLVED',
    resolution: 'RECOVERED',
    investigation: 'COMPLETED',
  });
  expect(found.incident.limit).toBeUndefined();
  // 調査の記録は、呼んだ順で、Claude に渡した内容と同じ
  expect(found.steps.map(({ tool, output }) => [tool, output])).toEqual(
    world.claude.results.map(({ name, content }) => [name, content]),
  );
  const { usage } = await control(world);
  expect(usage.spentUsd).toBeCloseTo(found.incident.costUsd!, 6);
  expect(found.incident.costUsd).toBeGreaterThan(0);
  expect(found.incident.costUsd).toBeLessThanOrEqual(1);
  expect(titles(world)).toEqual(
    scenario.recoversDuringInvestigation
      ? [TITLE.opened, TITLE.resolved, TITLE.report]
      : [TITLE.opened, TITLE.report, TITLE.resolved],
  );
  expectNoUpdates(world);
  return { ...found, report: must(found.report, 'REPORT') };
};
