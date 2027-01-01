import { SNSClient } from '@aws-sdk/client-sns';
import type { NotificationTask } from '@self-healing-bbs/notifier';
import { createLogger } from '@self-healing-bbs/shared';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import { createNotify } from './notify';

const TOPIC_ARN = 'arn:aws:sns:ap-northeast-1:123456789012:shbbs-notifications';
const ADMIN_URL = 'https://admin.example.com';

const task: NotificationTask = {
  taskId: 'task-1',
  kind: 'OPENED',
  incident: {
    incidentId: 'inc-1',
    status: 'OPEN',
    openedAt: '2027-01-01T01:00:00.000Z',
    alarmNames: ['shbbs-bbs-api-5xx'],
  },
  createdAt: '2027-01-01T01:00:00.000Z',
};

let output: ReturnType<typeof captureOutput>;
beforeEach(() => {
  output = captureOutput();
});
afterEach(() => vi.restoreAllMocks());

const setup = ({
  topicArn,
  adminUrl,
  statusCode = 200,
}: {
  topicArn?: string;
  adminUrl?: string;
  statusCode?: number;
}) => {
  const handle = vi.fn(() =>
    Promise.resolve({
      response: {
        statusCode,
        headers: {},
        body: Buffer.from(
          statusCode === 200
            ? '<PublishResponse><PublishResult><MessageId>1</MessageId></PublishResult></PublishResponse>'
            : '<ErrorResponse><Error><Code>NotFound</Code></Error></ErrorResponse>',
        ),
      },
    }),
  );
  const client = new SNSClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    maxAttempts: 1,
    requestHandler: { handle },
  });
  const notify = createNotify({ topicArn, adminUrl, client, logger: createLogger('test') });
  return { notify, handle };
};

test('送信先と管理画面の URL があれば送り、log を残す', async () => {
  const { notify, handle } = setup({ topicArn: TOPIC_ARN, adminUrl: ADMIN_URL });

  await notify(task);

  expect(handle).toHaveBeenCalledTimes(1);
  expect(output.entries()).toEqual([
    expect.objectContaining({ event: 'notification_sent', kind: 'OPENED', incidentId: 'inc-1' }),
  ]);
});

test.each([
  {},
  { topicArn: TOPIC_ARN },
  { adminUrl: ADMIN_URL },
  { topicArn: '', adminUrl: ADMIN_URL },
])('どちらかがなければ、送らずに正常に終える（%j）', async (env) => {
  const { notify, handle } = setup(env);

  await expect(notify(task)).resolves.toBeUndefined();

  expect(handle).not.toHaveBeenCalled();
  expect(output.entries()).toEqual([
    expect.objectContaining({
      event: 'notification_not_connected',
      kind: 'OPENED',
      incidentId: 'inc-1',
    }),
  ]);
});

test('送れなければ失敗にし、送ったという log は残さない', async () => {
  const { notify } = setup({ topicArn: TOPIC_ARN, adminUrl: ADMIN_URL, statusCode: 404 });

  await expect(notify(task)).rejects.toThrow();

  expect(output.text()).toBe('');
});
