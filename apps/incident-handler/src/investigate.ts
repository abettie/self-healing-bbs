import { InvokeCommand } from '@aws-sdk/client-lambda';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import type { Task } from '@self-healing-bbs/incident-store';
import { SafeError } from '@self-healing-bbs/shared';
import type { createLogger } from '@self-healing-bbs/shared';

export const createStartInvestigation = ({
  functionArn,
  client,
  logger,
}: {
  functionArn: string | undefined;
  client: LambdaClient;
  logger: ReturnType<typeof createLogger>;
}): ((task: Task) => Promise<void>) | undefined => {
  // Terraform の apply より先にコードが配置されると、起動先がない
  if (!functionArn) return undefined;

  return async ({ incident: { incidentId } }) => {
    const { StatusCode } = await client.send(
      new InvokeCommand({
        FunctionName: functionArn,
        InvocationType: 'Event',
        Payload: JSON.stringify({ action: 'investigate', incidentId }),
      }),
    );
    if (StatusCode !== 202) throw new SafeError('investigator was not invoked');
    logger.info('Investigation requested', { event: 'investigation_requested', incidentId });
  };
};
