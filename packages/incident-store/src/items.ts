import type { Incident } from './types';

// undefined の属性は marshall できず、応答にも出さない
export const compact = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

// table の key などを除いて、インシデントの項目だけを取り出す
export const toIncident = (item: Record<string, unknown>): Incident => {
  const { incidentId, status, openedAt, alarmNames, resolvedAt, resolution, skipReason } =
    item as unknown as Incident;
  return compact({
    incidentId,
    status,
    openedAt,
    alarmNames,
    resolvedAt,
    resolution,
    skipReason,
  });
};
