import type { SNSClient } from '@aws-sdk/client-sns';
import { createNotifier } from '@self-healing-bbs/notifier';
import type { NotificationTask } from '@self-healing-bbs/notifier';
import type { createLogger } from '@self-healing-bbs/shared';

export const createNotify = ({
  topicArn,
  adminUrl,
  client,
  logger,
}: {
  topicArn: string | undefined;
  adminUrl: string | undefined;
  client: SNSClient;
  logger: ReturnType<typeof createLogger>;
}): ((task: NotificationTask) => Promise<void>) => {
  // Terraform の apply より先にコードが配置されると、環境変数がない。
  // 失敗にすると通知のたびに実行が失敗するので、log だけ残して正常に終える
  if (!topicArn || !adminUrl) {
    return ({ kind, incident }) => {
      logger.info('Notification is not connected', {
        event: 'notification_not_connected',
        kind,
        incidentId: incident.incidentId,
      });
      return Promise.resolve();
    };
  }

  const notifier = createNotifier({ client, topicArn, adminUrl });
  return async (task) => {
    await notifier.notifyIncident(task);
    logger.info('Notification sent', {
      event: 'notification_sent',
      kind: task.kind,
      incidentId: task.incident.incidentId,
    });
  };
};
