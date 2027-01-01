import type {
  IncidentDetail,
  IncidentPage,
  InvestigationControl,
  InvestigationSetting,
  StepPage,
} from '@self-healing-bbs/incident-store/types';
import { ApiError } from '@self-healing-bbs/web-shared';
import type { useAuth } from '@self-healing-bbs/web-shared';

const NOT_FOUND_MESSAGE = 'インシデントが見つかりません。記録は 90 日で削除されます';
// apply の前は掲示板 API の 404、デプロイの前は仮のコードの 503 が返る
const UNAVAILABLE_MESSAGE =
  '管理 API を利用できません。AWS への反映（terraform apply とデプロイ）が済んでいないか、一時的に混み合っています';

const translate = (error: unknown): never => {
  if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 503)) throw error;
  const { status, requestId, code } = error;
  const message = code === 'incident_not_found' ? NOT_FOUND_MESSAGE : UNAVAILABLE_MESSAGE;
  throw new ApiError(message, status, requestId, code);
};

const incidentPath = (incidentId: string) => `/api/ops/incidents/${encodeURIComponent(incidentId)}`;

const withCursor = (path: string, cursor: string | null) =>
  cursor === null ? path : `${path}?cursor=${encodeURIComponent(cursor)}`;

export type SettingChange = { enabled: true; version: number | null } | { enabled: false };

export const createOpsApi = (request: ReturnType<typeof useAuth>['request']) => {
  const send: typeof request = (path, options) => request(path, options).catch(translate) as never;

  return {
    listIncidents: (cursor: string | null, signal?: AbortSignal) =>
      send<IncidentPage>(withCursor('/api/ops/incidents', cursor), { signal }),
    getIncident: (incidentId: string, signal?: AbortSignal) =>
      send<IncidentDetail>(incidentPath(incidentId), { signal }),
    listSteps: (incidentId: string, cursor: string | null, signal?: AbortSignal) =>
      send<StepPage>(withCursor(`${incidentPath(incidentId)}/steps`, cursor), { signal }),
    getControl: (signal?: AbortSignal) =>
      send<InvestigationControl>('/api/ops/investigation', { signal }),
    setInvestigation: (change: SettingChange) =>
      send<{ setting: InvestigationSetting }>('/api/ops/investigation', {
        method: 'PUT',
        body: change,
      }),
  };
};
