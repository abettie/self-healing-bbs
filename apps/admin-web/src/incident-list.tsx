import type { IncidentRecord } from '@self-healing-bbs/incident-store/types';
import { PageHeading, QueryStatus } from '@self-healing-bbs/web-shared';
import { Link } from 'react-router';
import { costText, incidentDurationText } from './format';
import { alarmLabel, incidentStatusLabel, investigationLabel } from './labels';
import { Time } from './time';
import { useIncidents } from './use-ops-api';

const IncidentItem = ({ incident }: { incident: IncidentRecord }) => {
  const manual = incident.trigger === 'MANUAL';
  return (
    <li>
      <Link to={`/incidents/${encodeURIComponent(incident.incidentId)}`}>
        <Time value={incident.openedAt} /> の{manual ? '手動の確認' : '障害'}
      </Link>
      <div className="meta">状態: {incidentStatusLabel(incident)}</div>
      {!manual && (
        <div className="meta">
          検知した内容: {incident.alarmNames.map(alarmLabel).join('、') || '記載なし'}
        </div>
      )}
      <div className="meta">調査: {investigationLabel(incident.investigation)}</div>
      {!manual && <div className="meta">継続時間: {incidentDurationText(incident)}</div>}
      <div className="meta">調査の費用: {costText(incident)}</div>
    </li>
  );
};

export const IncidentList = () => {
  const { query, incidents } = useIncidents();

  return (
    <>
      <PageHeading title="インシデント" />
      <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
        最新の状態に更新
      </button>
      {incidents?.length === 0 && !query.hasNextPage && <p>インシデントはまだありません</p>}
      {incidents && (
        <ul>
          {incidents.map((incident) => (
            <IncidentItem key={incident.incidentId} incident={incident} />
          ))}
        </ul>
      )}
      <QueryStatus query={query} />
    </>
  );
};
