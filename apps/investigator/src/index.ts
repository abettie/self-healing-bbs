import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createIncidentStore } from '@self-healing-bbs/incident-store';
import {
  createInvestigationTools,
  createToolClients,
  parseTargets,
} from '@self-healing-bbs/investigation-tools';
import { createNotifier } from '@self-healing-bbs/notifier';
import { awsClientConfig, createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import { createGetApiKey } from './api-key';
import { createClaude } from './claude';
import { createHandler } from './handler';

const logger = createLogger('investigator');
const client = new DynamoDBClient(awsClientConfig);
logDynamoDbErrors(client, logger);
const notifier = createNotifier({
  client: new SNSClient(awsClientConfig),
  topicArn: process.env.NOTIFICATION_TOPIC_ARN ?? '',
  adminUrl: process.env.ADMIN_URL ?? '',
});

export const handler = createHandler({
  store: createIncidentStore({
    client: DynamoDBDocumentClient.from(client),
    tableName: process.env.INCIDENTS_TABLE_NAME ?? '',
  }),
  getApiKey: createGetApiKey({
    ssmClient: new SSMClient(awsClientConfig),
    name: process.env.CLAUDE_API_KEY_PARAMETER ?? '',
  }),
  createClaude,
  createTools: () => {
    const targets = parseTargets(process.env.INVESTIGATION_TARGETS);
    return createInvestigationTools({ targets, clients: createToolClients(targets.roleArn) });
  },
  notifyReport: notifier.notifyReport,
  logger,
});
