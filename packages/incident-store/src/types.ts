export type AlarmState = 'OK' | 'ALARM' | 'INSUFFICIENT_DATA';
export type SkipReason = 'DISABLED' | 'NOT_CONNECTED';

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

export type TaskKind = 'OPENED' | 'REOPENED' | 'RESOLVED' | 'INVESTIGATE';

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
