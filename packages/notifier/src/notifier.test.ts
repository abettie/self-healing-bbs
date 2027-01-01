import { readFileSync } from 'node:fs';
import { SNSClient } from '@aws-sdk/client-sns';
import type { Incident } from '@self-healing-bbs/incident-store';
import { describe, expect, test } from 'vitest';
import { ALARM_DESCRIPTIONS } from './alarms';
import { createNotifier } from './index';
import type { NotificationTask, ReportInput } from './index';
import { plainText } from './text';

const TOPIC_ARN = 'arn:aws:sns:ap-northeast-1:123456789012:shbbs-notifications';
const ADMIN_URL = 'https://admin.example.com';
const LINK = `<${ADMIN_URL}/incidents/inc-1|管理画面で詳細を見る>`;
const ALARM_NAMES = Object.keys(ALARM_DESCRIPTIONS);

interface Published {
  version: string;
  source: string;
  id?: string;
  content: { textType: string; title: string; description: string };
  metadata: { enableCustomActions: boolean };
}

const setup = () => {
  const requests: URLSearchParams[] = [];
  const client = new SNSClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    maxAttempts: 1,
    requestHandler: {
      handle: (request: { body: string }) => {
        requests.push(new URLSearchParams(request.body));
        return Promise.resolve({
          response: {
            statusCode: 200,
            headers: {},
            body: Buffer.from(
              '<PublishResponse><PublishResult><MessageId>1</MessageId></PublishResult></PublishResponse>',
            ),
          },
        });
      },
    },
  });
  const notifier = createNotifier({ client, topicArn: TOPIC_ARN, adminUrl: ADMIN_URL });
  const published = () => JSON.parse(requests.at(-1)!.get('Message')!) as Published;
  return { notifier, requests, published };
};

const incident: Incident = {
  incidentId: 'inc-1',
  status: 'OPEN',
  openedAt: '2027-01-01T01:00:05.000Z',
  alarmNames: ['shbbs-bbs-api-5xx', 'shbbs-probe-failure'],
};

const resolved: Incident = {
  ...incident,
  status: 'RESOLVED',
  resolvedAt: '2027-01-01T15:30:00.000Z',
  resolution: 'RECOVERED',
};

const task = (kind: NotificationTask['kind'], value: Incident = incident): NotificationTask => ({
  taskId: 'task-1',
  kind,
  incident: value,
  createdAt: '2027-01-01T02:03:04.000Z',
});

const ALARM_LINES = ['• 掲示板の API が 5xx を返した', '• 外形監視が失敗した、または動いていない'];

const send = async (input: NotificationTask) => {
  const { notifier, published } = setup();
  await notifier.notifyIncident(input);
  return published().content;
};

test('custom notification の形で topic に送る', async () => {
  const { notifier, requests, published } = setup();

  await notifier.notifyIncident(task('OPENED'));

  expect(requests).toHaveLength(1);
  expect(requests[0]!.get('Action')).toBe('Publish');
  expect(requests[0]!.get('TopicArn')).toBe(TOPIC_ARN);
  expect(requests[0]!.has('Subject')).toBe(false);
  expect(published()).toMatchObject({
    version: '1.0',
    source: 'custom',
    id: 'task-1',
    content: { textType: 'client-markdown' },
    metadata: { enableCustomActions: false },
  });
});

describe('検知の通知', () => {
  test('発生時刻、内容、調査の依頼を伝える', async () => {
    await expect(send(task('OPENED'))).resolves.toEqual({
      textType: 'client-markdown',
      title: ':rotating_light: 障害を検知しました',
      description: [
        '*発生時刻*: 2027-01-01 10:00:05（日本時間）',
        '*検知した内容*:',
        ...ALARM_LINES,
        '*自動調査*: 依頼しました。結果は別の通知でお知らせします',
        LINK,
      ].join('\n'),
    });
  });

  test.each([
    ['DISABLED', '無効になっているため行いません'],
    ['NOT_CONNECTED', '準備ができていないため行いません'],
    ['MONTHLY_LIMIT', '今月の費用の上限に達したため行いません'],
  ] as const)('調査しない理由が %s なら、そのことを伝える', async (skipReason, text) => {
    const { description } = await send(task('OPENED', { ...incident, skipReason }));
    expect(description).toContain(`*自動調査*: ${text}\n`);
  });

  test.each([
    ['RECOVERED', '*補足*: この通知を作った時点で、すでに回復しています'],
    [
      'MONITORING_STOPPED',
      '*補足*: この通知を作った時点で、監視が停止しています（回復は確認できていません）',
    ],
  ] as const)('すでに完了（%s）していれば、補足する', async (resolution, note) => {
    for (const kind of ['OPENED', 'REOPENED'] as const) {
      const { description } = await send(task(kind, { ...resolved, resolution }));
      expect(description.endsWith(`\n${note}\n${LINK}`)).toBe(true);
    }
  });

  test('未知のアラーム名は、無害にして表示する', async () => {
    const { description } = await send(task('OPENED', { ...incident, alarmNames: ['<!channel>'] }));
    expect(description).toContain('• ＜!channel＞\n');
  });

  test('アラームがなければ、項目ごと省く', async () => {
    const { description } = await send(task('OPENED', { ...incident, alarmNames: [] }));
    expect(description).not.toContain('検知した内容');
  });
});

test('調査を行わなかった通知は、理由と人が調べる旨を伝える', async () => {
  await expect(
    send(task('INVESTIGATION_SKIPPED', { ...incident, skipReason: 'MONTHLY_LIMIT' })),
  ).resolves.toEqual({
    textType: 'client-markdown',
    title: ':warning: 調査を行いませんでした',
    description: [
      '*発生時刻*: 2027-01-01 10:00:05（日本時間）',
      '*理由*: 今月の費用の上限に達したため行いません',
      '人が調査してください。',
      LINK,
    ].join('\n'),
  });
});

test('調査が始まらなかった通知', async () => {
  await expect(send(task('INVESTIGATION_FAILED'))).resolves.toEqual({
    textType: 'client-markdown',
    title: ':warning: 調査が始まりませんでした',
    description: [
      '*発生時刻*: 2027-01-01 10:00:05（日本時間）',
      '調査結果は届きません。人が調査してください。',
      LINK,
    ].join('\n'),
  });
});

test('再発の通知', async () => {
  await expect(send(task('REOPENED'))).resolves.toEqual({
    textType: 'client-markdown',
    title: ':rotating_light: 障害が再発しました',
    description: [
      '*再発の確認*: 2027-01-01 11:03:04（日本時間）',
      '*最初の発生*: 2027-01-01 10:00:05（日本時間）',
      '*これまでに検知した内容*:',
      ...ALARM_LINES,
      '*自動調査*: 短時間の再発のため、新しい調査は行いません',
      LINK,
    ].join('\n'),
  });
});

describe('完了の通知', () => {
  const rest = [
    '*発生時刻*: 2027-01-01 10:00:05（日本時間）',
    '*検知していた内容*:',
    ...ALARM_LINES,
    LINK,
  ];

  test('回復した', async () => {
    await expect(send(task('RESOLVED', resolved))).resolves.toEqual({
      textType: 'client-markdown',
      title: ':white_check_mark: 障害から回復しました',
      description: [
        'すべてのアラームが正常に戻ったことを確認しました。',
        '*回復の確認*: 2027-01-02 00:30:00（日本時間）',
        ...rest,
      ].join('\n'),
    });
  });

  test('監視が停止した', async () => {
    const stopped: Incident = { ...resolved, resolution: 'MONITORING_STOPPED' };
    await expect(send(task('RESOLVED', stopped))).resolves.toEqual({
      textType: 'client-markdown',
      title: ':warning: 監視が停止したため、インシデントを閉じました',
      description: [
        '回復したかどうかは確認できていません。掲示板の状態を確認してください。',
        '*停止の確認*: 2027-01-02 00:30:00（日本時間）',
        ...rest,
      ].join('\n'),
    });
  });
});

describe('調査結果の通知', () => {
  const input: ReportInput = {
    incidentId: 'inc-1',
    outcome: 'COMPLETED',
    trigger: 'ALARM',
    report: {
      summary: '投稿が失敗した',
      impact: '全員が投稿できない',
      cause: '<@U123> の権限',
      actions: '',
    },
  };
  const body = [
    '*概要*',
    '投稿が失敗した',
    '',
    '*影響*',
    '全員が投稿できない',
    '',
    '*推定原因*',
    '＜＠U123＞ の権限',
    '',
    '*推奨する対応*',
    '記載なし',
    '',
    'AI による推定です。一部の記号は全角に置き換えているので、コマンドや根拠は管理画面で確認してください。',
    LINK,
  ];

  test.each([
    ['COMPLETED', ':mag: 調査結果が出ました', []],
    [
      'PARTIAL',
      ':mag: 調査結果が出ました（途中まで）',
      ['時間、費用、往復回数のいずれかの上限に達したため、途中までの結果です。'],
    ],
  ] as const)('%s', async (outcome, title, head) => {
    const { notifier, published } = setup();

    await notifier.notifyReport({ ...input, outcome });

    expect(published()).toStrictEqual({
      version: '1.0',
      source: 'custom',
      content: {
        textType: 'client-markdown',
        title,
        description: [...head, ...body].join('\n'),
      },
      metadata: { enableCustomActions: false },
    });
  });

  test.each([
    ['COMPLETED', ':mag: 疎通確認の結果が出ました'],
    ['PARTIAL', ':mag: 疎通確認の結果が出ました（途中まで）'],
  ] as const)('手動の %s は、疎通確認の題名にする', async (outcome, title) => {
    const { notifier, published } = setup();
    await notifier.notifyReport({ ...input, outcome, trigger: 'MANUAL' });
    expect(published().content.title).toBe(title);
  });

  test('全項目が長くても、公式の上限に収まる', async () => {
    const { notifier, published } = setup();
    const long = '🔥'.repeat(10_000);

    await notifier.notifyReport({
      incidentId: '00000000-0000-7000-8000-000000000000',
      outcome: 'PARTIAL',
      trigger: 'ALARM',
      report: { summary: long, impact: long, cause: long, actions: long },
    });

    const { title, description } = published().content;
    expect(title.length).toBeLessThanOrEqual(250);
    expect(description.length).toBeLessThanOrEqual(8000);
  });
});

test.each(['OPENED', 'REOPENED', 'RESOLVED'] as const)(
  '%s の通知は、すべてのアラームがあっても公式の上限に収まる',
  async (kind) => {
    const { title, description } = await send(task(kind, { ...resolved, alarmNames: ALARM_NAMES }));
    expect(title.length).toBeLessThanOrEqual(250);
    expect(description.length).toBeLessThanOrEqual(8000);
  },
);

test('アラームの説明は infra/monitoring.tf と一致する', () => {
  const source = readFileSync(new URL('../../../infra/monitoring.tf', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf('incident_alarms = {'),
    source.indexOf('resource "aws_cloudwatch_metric_alarm"'),
  );
  const pairs = [...block.matchAll(/\bname\s*=\s*"([^"]+)"[\s\S]*?\bdescription\s*=\s*"([^"]+)"/g)];

  expect(Object.fromEntries(pairs.map(([, name, description]) => [name, description]))).toEqual(
    ALARM_DESCRIPTIONS,
  );
});

describe('plainText', () => {
  test.each([
    ['<!channel>', '＜!channel＞'],
    ['<@U123>', '＜＠U123＞'],
    ['@here', '＠here'],
    ['<https://evil.example|x>', '＜https：//evil．example|x＞'],
    ['see https://evil.example/a.b now.', 'see https：//evil．example/a．b now.'],
    ['www.example.com と mailto:a@example.com', 'www．example．com と mailto：a＠example．com'],
    ['*太字*', '＊太字＊'],
    ['_斜体_', '＿斜体＿'],
    ['~取消~ & #general', '～取消～ ＆ ＃general'],
    ['```\ncode\n```', '｀｀｀\ncode\n｀｀｀'],
    ['> 引用', '＞ 引用'],
    ['foo_bar', 'foo_bar'],
    ['a\r\nb\rc\n\n\n\nd', 'a\nb\nc\n\nd'],
    ['  a\u0000\u200Bb\u202E\u2066c\uFEFF\td  ', 'abc\td'],
    ['', '記載なし'],
    [' \u200B\n ', '記載なし'],
  ])('%j を無害にする', (value, expected) => {
    expect(plainText(value, 1000)).toBe(expected);
  });

  test('上限までは切らない', () => {
    expect(plainText('🔥'.repeat(20), 20)).toBe('🔥'.repeat(20));
  });

  test('超えたら code point で切り、上限の中で続きがあることを示す', () => {
    expect(plainText('🔥'.repeat(21), 20)).toBe(`${'🔥'.repeat(10)}…（続きは管理画面）`);
  });
});
