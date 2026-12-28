import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle } from '@hono/aws-lambda';
import { awsClientConfig, createLogger, logDynamoDbErrors } from '@self-healing-bbs/shared';
import { createApp } from './app';
import { createPostStore } from './post-store';
import { getSettings } from './settings';

const logger = createLogger('bbs-api');
const client = new DynamoDBClient(awsClientConfig);
logDynamoDbErrors(client, logger);
const store = createPostStore({
  client: DynamoDBDocumentClient.from(client),
  tableName: process.env.POSTS_TABLE_NAME,
});

export const handler = handle(createApp({ logger, getSettings, store }));
