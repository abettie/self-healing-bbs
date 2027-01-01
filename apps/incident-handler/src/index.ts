import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SNSClient } from '@aws-sdk/client-sns';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createIncidentStore } from '@self-healing-bbs/incident-store';
import { awsClientConfig, createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import { z } from 'zod';
import { describeAlarms } from './alarms';
import { createHandler } from './handler';
import { createStartInvestigation } from './investigate';
import { createNotify } from './notify';

const logger = createLogger('incident-handler');
const client = new DynamoDBClient(awsClientConfig);
logDynamoDbErrors(client, logger);
const cloudWatch = new CloudWatchClient(awsClientConfig);
// 空の一覧を DescribeAlarms に渡すと、すべてのアラームが返る
const alarmNames = z
  .array(z.string())
  .min(1)
  .parse(JSON.parse(process.env.ALARM_NAMES ?? '[]'));

export const handler = createHandler({
  store: createIncidentStore({
    client: DynamoDBDocumentClient.from(client),
    tableName: process.env.INCIDENTS_TABLE_NAME ?? '',
  }),
  describeAlarms: () => describeAlarms(cloudWatch, alarmNames),
  alarmNames,
  logger,
  notify: createNotify({
    topicArn: process.env.NOTIFICATION_TOPIC_ARN,
    adminUrl: process.env.ADMIN_URL,
    client: new SNSClient(awsClientConfig),
    logger,
  }),
  startInvestigation: createStartInvestigation({
    functionArn: process.env.INVESTIGATOR_FUNCTION_ARN,
    client: new LambdaClient(awsClientConfig),
    logger,
  }),
});
