import type { IncidentDetail as Detail } from '@self-healing-bbs/incident-store/types';
import { PageHeading, QueryStatus } from '@self-healing-bbs/web-shared';
import { Link } from 'react-router';
import { costText, elapsedText, incidentDurationText } from './format';
import { InvestigationReportSection } from './investigation-report';
import { InvestigationSteps } from './investigation-steps';
import {
  alarmLabel,
  alarmStateLabel,
  failureReasonLabel,
  incidentStatusLabel,
  investigationLabel,
  limitLabel,
  skipReasonLabel,
} from './labels';
import { Time } from './time';
import { useIncident, useSteps } from './use-ops-api';

const Overview = ({ incident }: { incident: Detail['incident'] }) => {
  const manual = incident.trigger === 'MANUAL';
  const { investigation, investigationFinishedAt } = incident;
  const untilFinished = () => {
    if (investigationFinishedAt) return elapsedText(incident.openedAt, investigationFinishedAt);
    return investigation === 'PENDING' || investigation === 'RUNNING' ? '調査中' : 'なし';
  };

  return (
    <>
      <h2>概要</h2>
      <dl>
        <dt>状態</dt>
        <dd>{incidentStatusLabel(incident)}</dd>
        {manual ? (
          <>
            <dt>実行</dt>
            <dd>
              <Time value={incident.openedAt} seconds />
            </dd>
          </>
        ) : (
          <>
            <dt>発生</dt>
            <dd>
              <Time value={incident.openedAt} seconds />
            </dd>
            <dt>終了</dt>
            <dd>
              {incident.status === 'OPEN' ? '継続中' : <Time value={incident.resolvedAt} seconds />}
            </dd>
            <dt>継続時間</dt>
            <dd>{incidentDurationText(incident)}</dd>
            <dt>検知した内容</dt>
            <dd>{incident.alarmNames.map(alarmLabel).join('、') || '記載なし'}</dd>
            <dt>検知から調査終了まで</dt>
            <dd>{untilFinished()}</dd>
          </>
        )}
        <dt>ID</dt>
        <dd>{incident.incidentId}</dd>
      </dl>
    </>
  );
};

const AlarmHistory = ({ alarmEvents, alarmEventsTruncated }: Detail) => (
  <>
    <h2>検知と回復の履歴</h2>
    {alarmEventsTruncated && <p>新しい 100 件だけを表示しています</p>}
    {alarmEvents.length === 0 && <p>履歴はありません</p>}
    <ul>
      {alarmEvents.map((event) => (
        <li key={`${event.at}#${event.alarmName}`}>
          <Time value={event.at} seconds /> / {alarmLabel(event.alarmName)} /{' '}
          {alarmStateLabel(event.state)}
        </li>
      ))}
    </ul>
  </>
);

const Investigation = ({ incident }: { incident: Detail['incident'] }) => {
  const { investigation, skipReason, failureReason, limit, model } = incident;
  const { investigationStartedAt: startedAt, investigationFinishedAt: finishedAt } = incident;
  const duration = () => {
    if (startedAt && finishedAt) return elapsedText(startedAt, finishedAt);
    return startedAt && investigation === 'RUNNING' ? '調査中' : 'なし';
  };

  return (
    <>
      <h2>自動調査</h2>
      <dl>
        <dt>調査の状態</dt>
        <dd>{investigationLabel(investigation)}</dd>
        {(skipReason || failureReason || limit) && (
          <>
            <dt>理由</dt>
            {skipReason && <dd>{skipReasonLabel(skipReason)}</dd>}
            {failureReason && <dd>{failureReasonLabel({ ...incident, failureReason })}</dd>}
            {limit && <dd>{limitLabel(limit)}</dd>}
          </>
        )}
        <dt>model</dt>
        <dd>{model ?? 'なし'}</dd>
        <dt>開始</dt>
        <dd>{startedAt ? <Time value={startedAt} seconds /> : 'なし'}</dd>
        <dt>終了</dt>
        <dd>{finishedAt ? <Time value={finishedAt} seconds /> : 'なし'}</dd>
        <dt>調査の所要時間</dt>
        <dd>{duration()}</dd>
        <dt>AI の費用</dt>
        <dd>{costText(incident)}</dd>
      </dl>
    </>
  );
};

export const IncidentDetail = ({ incidentId }: { incidentId: string }) => {
  const query = useIncident(incidentId);
  const detail = query.data;
  // 詳細を取得できてから読み始める。失敗しても、ほかの節は残る
  const steps = useSteps(incidentId, detail !== undefined);
  const manual = detail?.incident.trigger === 'MANUAL';
  const title = detail ? (manual ? '手動の確認' : '障害') : 'インシデント';

  const reload = () => {
    void query.refetch();
    if (detail) void steps.refetch();
  };

  return (
    <>
      {/* 取得できたら、見出しを作り直して focus を移す */}
      <PageHeading key={detail ? 'loaded' : 'loading'} title={title} />
      <p>
        <Link to="/incidents">インシデントの一覧に戻る</Link>
      </p>
      <button type="button" disabled={query.isFetching || steps.isFetching} onClick={reload}>
        最新の状態に更新
      </button>
      <QueryStatus query={query} />
      {detail && (
        <>
          {manual && <p>手動で行った動作の確認の記録です。障害ではありません</p>}
          <Overview incident={detail.incident} />
          {!manual && <AlarmHistory {...detail} />}
          <Investigation incident={detail.incident} />
          <InvestigationReportSection {...detail} />
          <InvestigationSteps query={steps} running={detail.incident.investigation === 'RUNNING'} />
        </>
      )}
    </>
  );
};
