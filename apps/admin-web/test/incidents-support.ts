import type {
  IncidentDetail,
  IncidentRecord,
  NumberedStep,
} from '@self-healing-bbs/incident-store/types';
import { HttpResponse, http } from 'msw';
import { server } from './support';

export const ID = '019b6400-0000-7000-8000-0000000000a1';
export const AT = '2026-12-28T01:00:00.000Z';

export const incident = (extra: Partial<IncidentRecord> = {}): IncidentRecord => ({
  incidentId: ID,
  status: 'RESOLVED',
  openedAt: AT,
  resolvedAt: '2026-12-28T02:02:03.000Z',
  resolution: 'RECOVERED',
  alarmNames: ['shbbs-probe-failure'],
  trigger: 'ALARM',
  investigation: 'COMPLETED',
  model: 'claude-test',
  investigationStartedAt: '2026-12-28T01:00:10.000Z',
  investigationFinishedAt: '2026-12-28T01:01:15.000Z',
  costUsd: 0.41234,
  ...extra,
});

export const report = (
  extra: Partial<NonNullable<IncidentDetail['report']>> = {},
): NonNullable<IncidentDetail['report']> => ({
  verdict: 'cause_identified',
  confidence: 'medium',
  summary: '概要の文',
  impact: '影響の文',
  cause: '原因の文',
  evidence: [{ tool: 'get_logs', fact: '根拠の事実' }],
  actions: [
    {
      kind: 'rollback',
      target: 'bbs-api',
      value: '12',
      detail: '対応の理由',
      procedure: ['手順その一', '手順その二'],
      command: 'run rollback',
    },
  ],
  checked: '調べた範囲の文',
  unresolved: '',
  suspicious_instructions: false,
  sanitized: false,
  ...extra,
});

export const detail = (extra: Partial<IncidentDetail> = {}): IncidentDetail => ({
  incident: incident(),
  alarmEvents: [
    { alarmName: 'shbbs-probe-failure', state: 'ALARM', at: AT },
    { alarmName: 'shbbs-probe-failure', state: 'OK', at: '2026-12-28T02:02:03.000Z' },
  ],
  alarmEventsTruncated: false,
  report: report(),
  ...extra,
});

export const step = (number: number, extra: Partial<NumberedStep> = {}): NumberedStep => ({
  number,
  tool: 'get_logs',
  input: '{"minutes":5}',
  output: 'そのままの文字列',
  isError: false,
  startedAt: AT,
  durationMs: 350,
  ...extra,
});

export const useDetail = (value: IncidentDetail, steps: NumberedStep[] = []) =>
  server.use(
    http.get('*/api/ops/incidents/:id', () => HttpResponse.json(value)),
    http.get('*/api/ops/incidents/:id/steps', () => HttpResponse.json({ steps, nextCursor: null })),
  );
