import { PublishCommand } from '@aws-sdk/client-sns';
import type { SNSClient } from '@aws-sdk/client-sns';
import { incidentMessage, reportMessage } from './messages';
import type { Message, NotificationTask, ReportInput } from './messages';

export const createNotifier = ({
  client,
  topicArn,
  adminUrl,
}: {
  client: SNSClient;
  topicArn: string;
  adminUrl: string;
}) => {
  // Amazon Q Developer の custom notification の形にする
  const publish = async ({ title, description, id }: Message) => {
    await client.send(
      new PublishCommand({
        TopicArn: topicArn,
        Message: JSON.stringify({
          version: '1.0',
          source: 'custom',
          id,
          content: { textType: 'client-markdown', title, description },
          metadata: { enableCustomActions: false },
        }),
      }),
    );
  };

  return {
    notifyIncident: (task: NotificationTask) => publish(incidentMessage(task, adminUrl)),
    notifyReport: (input: ReportInput) => publish(reportMessage(input, adminUrl)),
  };
};

export type Notifier = ReturnType<typeof createNotifier>;
