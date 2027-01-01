// mock の AWS の中身。値はすべて架空
import type { AlarmState } from '@self-healing-bbs/incident-store';
import type { createDynamoDb } from './dynamodb';
import type { Statement } from './iam-policy';

export const ACCOUNT = '123456789012';
export const REGION = 'ap-northeast-1';
export const GLOBAL_REGION = 'us-east-1';

export const arn = (service: string, rest: string, region = REGION) =>
  `arn:aws:${service}:${region}:${ACCOUNT}:${rest}`;

export const INCIDENTS_TABLE = 'shbbs-incidents';
export const POSTS_TABLE = 'shbbs-posts';
export const TOPIC_ARN = arn('sns', 'shbbs-notifications');
export const INVESTIGATOR_ARN = arn('lambda', 'function:shbbs-investigator:live');
export const API_ID = 'abc123api';
export const DISTRIBUTION_ID = 'E1DISTRIBUTION';
export const BUCKET = 'shbbs-artifact-test';
export const CONFIG_PATH = '/self-healing-bbs/config/bbs';
export const HISTORY_PATH = '/self-healing-bbs/deploy/history';
export const API_KEY_PARAMETER = '/self-healing-bbs/secret/claude-api-key';
export const CREDENTIALS_PARAMETER = '/self-healing-bbs/secret/probe-credentials';
export const ADMIN_URL = 'https://bbs-admin.example.com';
export const BBS_URL = 'https://bbs.example.com';
export const USER_POOL_ID = 'ap-northeast-1_EXAMPLE';
export const CLIENT_ID = 'exampleprobeclientid';
export const BBS_API_ROLE = 'shbbs-bbs-api';
export const LOG_GROUPS = {
  bbs_api: '/aws/lambda/shbbs-bbs-api',
  bbs_api_access: '/aws/apigateway/shbbs-bbs-api',
  probe: '/aws/lambda/shbbs-probe',
};

export interface LogEvent {
  timestamp: number;
  message: string;
}

export interface MetricPoint {
  namespace: string;
  metricName: string;
  /** dimension の値。なければ空 */
  dimension: string;
  time: number;
  value: number;
}

export interface Alarm {
  state: AlarmState;
  since: number;
  description: string;
  namespace: string;
  metricName: string;
}

export interface ParameterVersion {
  value: string;
  type: 'String' | 'SecureString';
  at: number;
}

export interface LambdaFunction {
  version: string;
  timeout: number;
  memory: number;
  lastModified: number;
  environment: Record<string, string>;
  reservedConcurrency?: number;
  /** resource policy の statement。なければ policy がない */
  permissions?: object[];
}

export interface TrailEvent {
  name: string;
  source: string;
  region: string;
  time: number;
  readOnly: boolean;
  userAgent: string;
  request: Record<string, unknown>;
}

export interface Route {
  routeId: string;
  routeKey: string;
  target: string;
  authorizationType: string;
  authorizerId: string;
  authorizationScopes: string[];
}

export interface Fault {
  principal: string;
  service: string;
  operation: string;
  status: number;
  code: string;
  message: string;
}

export interface Recorded {
  principal: string;
  service: string;
  operation: string;
  action: string;
  resource: string;
  context: Record<string, string | string[]>;
  input: unknown;
  denied: boolean;
}

export interface SentNotification {
  sender: string;
  title: string;
  description: string;
}

export interface AwsState {
  dynamo: ReturnType<typeof createDynamoDb>;
  logs: Map<string, LogEvent[]>;
  metrics: MetricPoint[];
  alarms: Map<string, Alarm>;
  parameters: Map<string, ParameterVersion[]>;
  functions: Record<'bbs-api' | 'probe', LambdaFunction>;
  /** 主体ごとの identity policy */
  policies: Record<string, Statement[]>;
  routes: Route[];
  trail: TrailEvent[];
  source: Map<string, string>;
  /** AssumeRole で発行した access key */
  assumedKeys: Set<string>;
  faults: Fault[];
  records: Recorded[];
  notifications: SentNotification[];
  queued: { functionName: string; payload: unknown }[];
}
