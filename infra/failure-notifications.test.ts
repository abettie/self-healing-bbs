import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

// EventBridge の pattern のうち、使っている形だけを扱う
type Matcher = string | { wildcard: string } | { 'anything-but': string } | { exists: false };
interface Pattern {
  [key: string]: Matcher[] | Pattern;
}

interface Notification {
  version: string;
  source: string;
  content: { textType: string; title: string; description: string };
  metadata: { enableCustomActions: boolean };
}

interface Rule {
  description: string;
  pattern: Pattern;
  input_paths: Record<string, string>;
  template: Notification;
}

const rules = JSON.parse(
  readFileSync(new URL('./failure-notifications.json', import.meta.url), 'utf8'),
) as Record<string, Rule>;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchesValue = (matcher: Matcher, value: unknown) => {
  if (typeof matcher === 'string') return value === matcher;
  if ('exists' in matcher) return value === undefined;
  if (typeof value !== 'string') return false;
  if ('anything-but' in matcher) return value !== matcher['anything-but'];
  return new RegExp(`^${matcher.wildcard.split('*').map(escapeRegExp).join('.*')}$`).test(value);
};

const matches = (pattern: Pattern, event: unknown): boolean =>
  Object.entries(pattern).every(([key, expected]) => {
    const value = (event as Record<string, unknown> | undefined)?.[key];
    return Array.isArray(expected)
      ? expected.some((matcher) => matchesValue(matcher, value))
      : matches(expected, value);
  });

const matchedRules = (event: object) =>
  Object.keys(rules).filter((key) => matches(rules[key]!.pattern, event));

const valueAt = (event: object, path: string) =>
  path
    .slice('$.'.length)
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], event) as string;

const transform = ({ input_paths, template }: Rule, event: object) =>
  JSON.stringify(template).replace(/<([^<>]+)>/g, (_, name: string) =>
    JSON.stringify(valueAt(event, input_paths[name]!)).slice(1, -1),
  );

const ACCOUNT = '123456789012';
const REGION = 'ap-northeast-1';
const TIME = '2027-01-01T01:00:00Z';

const alarmEvent = (alarmName: string, state = 'ALARM') => ({
  version: '0',
  id: 'c4c1c1c9-6542-e61b-6ef0-8c4d36933a92',
  'detail-type': 'CloudWatch Alarm State Change',
  source: 'aws.cloudwatch',
  account: ACCOUNT,
  time: TIME,
  region: REGION,
  resources: [`arn:aws:cloudwatch:${REGION}:${ACCOUNT}:alarm:${alarmName}`],
  detail: {
    alarmName,
    state: { value: state, reason: 'Threshold Crossed', timestamp: '2027-01-01T01:00:00.000+0000' },
    previousState: { value: state === 'OK' ? 'ALARM' : 'OK' },
  },
});

const failureEvent = (
  functionName: string,
  requestPayload: object,
  condition = 'EventAgeExceeded',
) => {
  const functionArn = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${functionName}:live`;
  return {
    version: '0',
    id: '316aa6e1-2b94-8a7f-8c2b-4b5c9c6f1a2d',
    'detail-type': 'Lambda Function Invocation Result - Failure',
    source: 'lambda',
    account: ACCOUNT,
    time: TIME,
    region: REGION,
    resources: [functionArn],
    detail: {
      version: '1.0',
      timestamp: '2027-01-01T01:00:00.000Z',
      requestContext: {
        requestId: 'e4b46cbf-b738-4aa0-8880-a18cdf61200e',
        functionArn,
        condition,
        approximateInvokeCount: 1,
      },
      requestPayload,
    },
  };
};

const EVENTS = {
  incident_handler_errors: alarmEvent('shbbs-incident-handler-errors'),
  investigator_errors: alarmEvent('shbbs-investigator-errors'),
  incident_handler_not_run: failureEvent('shbbs-incident-handler', alarmEvent('shbbs-bbs-api-5xx')),
  investigator_not_run: failureEvent('shbbs-investigator', { taskId: 'task-1' }),
};

test('rule ごとに event の例がある', () => {
  expect(Object.keys(rules).sort()).toEqual(Object.keys(EVENTS).sort());
});

describe.each(Object.entries(EVENTS))('%s', (key, event) => {
  const rule = rules[key]!;

  test('この rule だけが一致する', () => {
    expect(matchedRules(event)).toEqual([key]);
  });

  test('custom notification の形の JSON に変換し、公式の上限に収まる', () => {
    const text = transform(rule, event);
    const notification = JSON.parse(text) as Notification;

    expect(text).not.toMatch(/[<>]/);
    expect(notification).toMatchObject({
      version: '1.0',
      source: 'custom',
      content: { textType: 'client-markdown' },
      metadata: { enableCustomActions: false },
    });
    expect(notification.content.title.length).toBeLessThanOrEqual(250);
    expect(notification.content.description.length).toBeLessThanOrEqual(8000);
    expect(notification.content.description).toContain(`*時刻*: ${TIME}（UTC）`);
  });

  test('変数と input_paths が過不足なく一致し、ほかに < > がない', () => {
    const text = JSON.stringify(rule.template);
    const used = new Set([...text.matchAll(/<([^<>]+)>/g)].map(([, name]) => name!));

    expect([...used].sort()).toEqual(Object.keys(rule.input_paths).sort());
    expect(text.replace(/<[^<>]+>/g, '')).not.toMatch(/[<>&]/);
  });
});

test('起動できなかったアラームと理由を伝える', () => {
  const text = transform(rules.incident_handler_not_run!, EVENTS.incident_handler_not_run);

  expect((JSON.parse(text) as Notification).content.description).toContain(
    '*アラーム*: shbbs-bbs-api-5xx（ALARM）\n',
  );
  expect(text).toContain('*理由*: EventAgeExceeded');
});

test.each([
  ['受信処理の失敗のアラームが OK になった', alarmEvent('shbbs-incident-handler-errors', 'OK')],
  ['調査の失敗のアラームが OK になった', alarmEvent('shbbs-investigator-errors', 'OK')],
  ['掲示板のアラーム', alarmEvent('shbbs-bbs-api-5xx')],
  [
    '実行したが失敗した（incident-handler）',
    failureEvent('shbbs-incident-handler', alarmEvent('shbbs-bbs-api-5xx'), 'RetriesExhausted'),
  ],
  [
    '実行したが失敗した（investigator）',
    failureEvent('shbbs-investigator', { taskId: 'task-1' }, 'RetriesExhausted'),
  ],
  ['照合を起動できなかった', failureEvent('shbbs-incident-handler', { action: 'reconcile' })],
])('%s ときは通知しない', (_, event) => {
  expect(matchedRules(event)).toEqual([]);
});
