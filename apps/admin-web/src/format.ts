import type { IncidentRecord } from '@self-healing-bbs/incident-store/types';

const UNKNOWN = '不明';

const formatSeconds = (total: number) => {
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours} 時間 ${minutes} 分 ${seconds} 秒`;
  return minutes ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
};

/** 2 つの日時の差。読めないときと負のときは「不明」 */
export const elapsedText = (from: string | undefined, to: string | undefined) => {
  const ms = Date.parse(to ?? '') - Date.parse(from ?? '');
  return ms >= 0 ? formatSeconds(Math.floor(ms / 1000)) : UNKNOWN;
};

export const toolDurationText = (ms: number) => {
  if (!Number.isFinite(ms) || ms < 0) return UNKNOWN;
  return ms < 1000 ? `${Math.round(ms)} ms` : formatSeconds(Math.floor(ms / 1000));
};

// 継続中は、画面の時計で計算しない
export const incidentDurationText = ({ status, openedAt, resolvedAt }: IncidentRecord) =>
  status === 'OPEN' ? '継続中' : elapsedText(openedAt, resolvedAt);

export const usdText = (value: number) => {
  if (!Number.isFinite(value)) return UNKNOWN;
  if (value === 0) return '0 USD';
  return value > 0 && value < 0.0001 ? '0.0001 USD 未満' : `${value.toFixed(4)} USD`;
};

export const costText = ({ costUsd, investigation, investigationStartedAt }: IncidentRecord) => {
  if (costUsd !== undefined) return usdText(costUsd);
  if (!investigationStartedAt) return 'なし（調査を始めていない）';
  if (investigation === 'RUNNING') return '調査の終了後に確定';
  // 強制終了した調査は精算されず、予約した額が残る
  return '不明（途中で止まったため。月の費用には上限の 1 USD として数えています）';
};
