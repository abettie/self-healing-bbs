import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Logger } from '@aws-lambda-powertools/logger';

interface CommandInput {
  TableName?: string;
  TransactItems?: Record<string, { TableName?: string }>[];
  RequestItems?: Record<string, unknown>;
}

interface DynamoDbError extends Error {
  $metadata?: { httpStatusCode?: number; requestId?: string };
  CancellationReasons?: { Code?: string }[];
}

const tableNamesOf = (input: CommandInput): string[] => [
  ...new Set(
    [
      input.TableName,
      ...(input.TransactItems ?? []).flatMap((item) =>
        Object.values(item).map((operation) => operation.TableName),
      ),
      ...Object.keys(input.RequestItems ?? {}),
    ].filter((name) => name !== undefined),
  ),
];

// 条件付き書き込みの不成立は、正常な処理の一部
const isExpected = ({ name, CancellationReasons }: DynamoDbError): boolean =>
  name === 'ConditionalCheckFailedException' ||
  (name === 'TransactionCanceledException' &&
    !!CancellationReasons?.length &&
    CancellationReasons.every(({ Code }) => Code === 'None' || Code === 'ConditionalCheckFailed'));

/** この client のすべての操作の失敗を、再試行が尽きたときに 1 回だけ log に出す。 */
export const logDynamoDbErrors = (client: DynamoDBClient, logger: Pick<Logger, 'error'>): void => {
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (cause) {
        const error = cause as DynamoDbError;
        if (!isExpected(error)) {
          logger.error('DynamoDB operation failed', {
            event: 'dynamodb_error',
            operation: context.commandName?.replace(/Command$/, ''),
            tableNames: tableNamesOf(args.input as CommandInput),
            errorName: error.name,
            httpStatusCode: error.$metadata?.httpStatusCode,
            awsRequestId: error.$metadata?.requestId,
          });
        }
        throw cause;
      }
    },
    { step: 'initialize', name: 'logDynamoDbErrors' },
  );
};
