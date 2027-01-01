import { plainText } from './text';

/** infra/monitoring.tf の name と description に合わせる（ずれは単体テストで検出する） */
export const ALARM_DESCRIPTIONS: Record<string, string> = {
  'shbbs-bbs-api-5xx': '掲示板の API が 5xx を返した',
  'shbbs-bbs-api-errors': 'bbs-api の実行が失敗した',
  'shbbs-bbs-api-throttles': 'bbs-api の実行が同時実行数の制限で拒否された',
  'shbbs-dynamodb-errors': 'bbs-api で DynamoDB の呼び出しが失敗した',
  'shbbs-probe-failure': '外形監視が失敗した、または動いていない',
};

export const describeAlarmName = (name: string): string =>
  ALARM_DESCRIPTIONS[name] ?? plainText(name, 100);
