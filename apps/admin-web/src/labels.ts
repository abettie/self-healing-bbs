import type { IncidentRecord } from '@self-healing-bbs/incident-store/types';
import { ALARM_DESCRIPTIONS } from '@self-healing-bbs/notifier/alarms';

// 知らない値は、値そのものを出す
const labelOf = (labels: Record<string, string>) => (value: string) =>
  Object.hasOwn(labels, value) ? labels[value]! : value;

export const alarmLabel = labelOf(ALARM_DESCRIPTIONS);

export const alarmStateLabel = labelOf({ ALARM: '異常', OK: '正常に復帰' });

export const investigationLabel = labelOf({
  PENDING: '開始待ち',
  RUNNING: '調査中',
  COMPLETED: '完了',
  PARTIAL: '途中まで（上限に到達）',
  FAILED: '失敗',
  SKIPPED: '行っていない',
});

export const skipReasonLabel = labelOf({
  DISABLED: '自動調査が無効だったため',
  NOT_CONNECTED: '調査の準備ができていなかったため',
  MONTHLY_LIMIT: '今月の費用の上限に達したため',
});

export const limitLabel = labelOf({
  TIME: '時間の上限',
  COST: '1 件の費用の上限',
  TURNS: '往復回数の上限',
});

const failureLabel = labelOf({
  API_AUTHENTICATION: 'Claude API の認証に失敗したため',
  API_BILLING: 'Claude API の支払いの問題のため',
  API_BAD_REQUEST: 'Claude API が要求を受け付けなかったため',
  API_RATE_LIMITED: 'Claude API の利用の制限を超えたため',
  API_UNAVAILABLE: 'Claude API に接続できないか、一時的に利用できなかったため',
  REFUSED: 'AI が調査を断ったため',
  INVALID_RESPONSE: 'AI の応答が想定した形式でなかったため',
  API_KEY_NOT_REGISTERED: 'Claude API の key が登録されていないため',
  INTERNAL_ERROR: '調査の処理の中でエラーが起きたため',
});

export const failureReasonLabel = ({
  failureReason,
  investigationStartedAt,
}: IncidentRecord & { failureReason: string }) => {
  if (failureReason !== 'ABANDONED') return failureLabel(failureReason);
  return investigationStartedAt ? '調査が途中で止まったため' : '調査が始まらなかったため';
};

export const verdictLabel = labelOf({
  cause_identified: '原因を特定',
  cause_unknown: '原因は不明',
  recovered: '回復済み',
  no_anomaly: '異常なし',
});

export const confidenceLabel = labelOf({ high: '高', medium: '中', low: '低', none: 'なし' });

export const actionLabel = labelOf({
  rollback: '直前の version に戻す',
  restore_config: 'アプリ設定を戻す',
  remove_reserved_concurrency: '同時実行数の予約を削除する',
  apply_terraform: 'Terraform を適用し直す',
  fix_code: 'コードを修正する',
  check: '人が確認する',
});

export const incidentStatusLabel = ({ trigger, status, resolution }: IncidentRecord) => {
  if (trigger === 'MANUAL') return '手動の確認（障害ではない）';
  if (status === 'OPEN') return '発生中';
  if (status !== 'RESOLVED') return String(status);
  if (resolution === undefined) return '終了';
  return labelOf({
    RECOVERED: '回復',
    MONITORING_STOPPED: '監視の停止により終了（回復は未確認）',
  })(resolution);
};
