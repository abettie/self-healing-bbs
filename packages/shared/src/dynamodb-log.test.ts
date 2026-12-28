import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, test, vi } from 'vitest';
import { logDynamoDbErrors } from './dynamodb-log';

const setup = (statusCode: number, body: object) => {
  const handle = vi.fn(() =>
    Promise.resolve({
      response: {
        statusCode,
        headers: { 'x-amzn-requestid': 'req-1' },
        body: Buffer.from(JSON.stringify(body)),
      },
    }),
  );
  const client = new DynamoDBClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    maxAttempts: 2,
    requestHandler: { handle },
  });
  const logger = { error: vi.fn() };
  const document = DynamoDBDocumentClient.from(client);
  logDynamoDbErrors(client, logger);
  return { document, logger, handle };
};

const query = new QueryCommand({
  TableName: 'posts',
  KeyConditionExpression: 'id = :id',
  ExpressionAttributeValues: { ':id': 'secret-value' },
});

const transaction = new TransactWriteCommand({
  TransactItems: [
    { Put: { TableName: 'posts', Item: { id: '1' } } },
    { Delete: { TableName: 'threads', Key: { id: '1' } } },
    { Delete: { TableName: 'posts', Key: { id: '2' } } },
  ],
});

const cancelled = (...codes: string[]) => ({
  __type: 'com.amazonaws.dynamodb.v20120810#TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
});

describe('logDynamoDbErrors', () => {
  test('再試行がすべて失敗したときに 1 回だけ出す', async () => {
    const { document, logger, handle } = setup(500, { __type: 'InternalServerError' });

    await expect(document.send(query)).rejects.toThrow();

    expect(handle).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('DynamoDB operation failed', {
      event: 'dynamodb_error',
      operation: 'Query',
      tableNames: ['posts'],
      errorName: 'InternalServerError',
      httpStatusCode: 500,
      awsRequestId: 'req-1',
    });
  });

  test('transaction の table 名を重複なく出す', async () => {
    const { document, logger } = setup(400, cancelled('None', 'ValidationError', 'None'));

    await expect(document.send(transaction)).rejects.toThrow();

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      'DynamoDB operation failed',
      expect.objectContaining({
        operation: 'TransactWriteItems',
        tableNames: ['posts', 'threads'],
      }),
    );
  });

  test('競合に他の理由が混ざる取り消しは出す', async () => {
    const { document, logger } = setup(400, cancelled('TransactionConflict', 'ValidationError'));

    await expect(document.send(transaction)).rejects.toThrow();

    expect(logger.error).toHaveBeenCalledOnce();
  });

  test.each([
    ['条件の不成立', { __type: 'ConditionalCheckFailedException' }],
    ['条件だけが理由の取り消し', cancelled('None', 'ConditionalCheckFailed', 'None')],
    ['transaction の競合', { __type: 'TransactionConflictException' }],
    ['競合が理由の取り消し', cancelled('None', 'TransactionConflict', 'None')],
    ['条件の不成立と競合の混在', cancelled('ConditionalCheckFailed', 'TransactionConflict')],
  ])('%sは出さない', async (_, body) => {
    const { document, logger } = setup(400, body);

    await expect(document.send(transaction)).rejects.toThrow();

    expect(logger.error).not.toHaveBeenCalled();
  });
});
