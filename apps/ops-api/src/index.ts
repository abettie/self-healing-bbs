import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle } from '@hono/aws-lambda';
import { createIncidentAdminStore } from '@self-healing-bbs/incident-store';
import { awsClientConfig, createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import { createApp } from './app';

const logger = createLogger('ops-api');
const client = new DynamoDBClient(awsClientConfig);
logDynamoDbErrors(client, logger);
const store = createIncidentAdminStore({
  client: DynamoDBDocumentClient.from(client),
  tableName: process.env.INCIDENTS_TABLE_NAME,
});

export const handler = handle(createApp({ logger, store }));
