export type AlarmState = 'OK' | 'ALARM' | 'INSUFFICIENT_DATA';
export type SkipReason = 'DISABLED' | 'NOT_CONNECTED' | 'MONTHLY_LIMIT';

export interface Incident {
  incidentId: string;
  status: 'OPEN' | 'RESOLVED';
  openedAt: string;
  alarmNames: string[];
  resolvedAt?: string;
  resolution?: 'RECOVERED' | 'MONITORING_STOPPED';
  skipReason?: SkipReason;
}

export interface AlarmEvent {
  alarmName: string;
  state: 'OK' | 'ALARM';
  at: string;
}

export type TaskKind =
  | 'OPENED'
  | 'REOPENED'
  | 'RESOLVED'
  | 'INVESTIGATE'
  | 'INVESTIGATION_SKIPPED'
  | 'INVESTIGATION_FAILED';

export interface Task {
  taskId: string;
  kind: TaskKind;
  incident: Incident;
  createdAt: string;
}

export interface Latest {
  incident: Incident;
  version: number;
}

export interface Change {
  /** 書いた後の内容 */
  incident: Incident;
  isNew: boolean;
  /** 順序どおりに作る */
  tasks: TaskKind[];
  history: AlarmEvent[];
}

export type InvestigationStatus =
  'PENDING' | 'SKIPPED' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'FAILED';
export type InvestigationTrigger = 'ALARM' | 'MANUAL';
export type InvestigationLimit = 'TIME' | 'COST' | 'TURNS';

/** tool の 1 回の実行の記録 */
export interface InvestigationStep {
  tool: string;
  input: string;
  output: string;
  isError: boolean;
  startedAt: string;
  durationMs: number;
}

export type Verdict = 'cause_identified' | 'cause_unknown' | 'recovered' | 'no_anomaly';
export type Confidence = 'high' | 'medium' | 'low' | 'none';
export type ActionKind =
  | 'rollback'
  | 'restore_config'
  | 'remove_reserved_concurrency'
  | 'apply_terraform'
  | 'fix_code'
  | 'check';

export interface ReportAction {
  kind: ActionKind;
  target: string | null;
  value: string | null;
  detail: string;
  /** 手順とコマンドは、プログラムが付ける */
  procedure: string[];
  command: string | null;
}

/** 検証済みの報告。store は中身を解釈しない */
export interface InvestigationReport {
  verdict: Verdict;
  confidence: Confidence;
  summary: string;
  impact: string;
  cause: string;
  evidence: { tool: string; fact: string }[];
  actions: ReportAction[];
  checked: string;
  unresolved: string;
  suspicious_instructions: boolean;
  /** 秘密情報、URL、コマンドなどを取り除いた */
  sanitized: boolean;
}

/** 管理画面に返すインシデント */
export interface IncidentRecord extends Incident {
  /** 属性がなければ 'ALARM' */
  trigger: InvestigationTrigger;
  investigation: InvestigationStatus;
  model?: string;
  investigationStartedAt?: string;
  investigationFinishedAt?: string;
  /** 強制終了した調査にはない */
  costUsd?: number;
  limit?: InvestigationLimit;
  failureReason?: string;
}

export interface IncidentPage {
  incidents: IncidentRecord[];
  nextCursor: string | null;
}

export interface IncidentDetail {
  incident: IncidentRecord;
  /** 古い順。多いときは新しいものだけ */
  alarmEvents: AlarmEvent[];
  alarmEventsTruncated: boolean;
  report: InvestigationReport | null;
}

export interface NumberedStep extends InvestigationStep {
  number: number;
}

export interface StepPage {
  steps: NumberedStep[];
  nextCursor: string | null;
}

export interface InvestigationSetting {
  enabled: boolean;
  /** 一度も変更していなければ null */
  version: number | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface InvestigationUsage {
  /** UTC の YYYY-MM */
  month: string;
  spentUsd: number;
  limitUsd: number;
  perInvestigationUsd: number;
  limitReached: boolean;
}

export interface InvestigationControl {
  setting: InvestigationSetting;
  usage: InvestigationUsage;
}
