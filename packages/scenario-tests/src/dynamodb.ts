// memory 上の DynamoDB。wire の形式（AttributeValue）のまま持つ
import { AwsError } from './wire';
import { applyUpdate, evaluateCondition } from './dynamodb-expression';
import type { Item, Names } from './dynamodb-expression';

const ERROR_PREFIX = 'com.amazonaws.dynamodb.v20120810#';

interface Write extends Names {
  TableName: string;
  Key?: Item;
  Item?: Item;
  UpdateExpression?: string;
  ConditionExpression?: string;
  ReturnValues?: string;
  ReturnValuesOnConditionCheckFailure?: string;
}

export interface QueryInput extends Names {
  TableName: string;
  IndexName?: string;
  KeyConditionExpression: string;
  ScanIndexForward?: boolean;
  Limit?: number;
  ExclusiveStartKey?: Item;
  ProjectionExpression?: string;
}

const KEY_CONDITIONS = [/^pk = :\w+( AND begins_with\(sk, :\w+\))?$/, /^gsi1pk = :\w+$/];

const text = (item: Item, name: string) => {
  const value = item[name]?.S;
  return typeof value === 'string' ? value : '';
};

export const createDynamoDb = () => {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    const found = tables.get(name);
    if (found) return found;
    const created = new Map<string, Item>();
    tables.set(name, created);
    return created;
  };
  const keyOf = (item: Item) => `${text(item, 'pk')}\u0000${text(item, 'sk')}`;

  const check = (write: Write) => {
    const current = table(write.TableName).get(keyOf(write.Key ?? write.Item!));
    const passed =
      write.ConditionExpression === undefined ||
      evaluateCondition(write.ConditionExpression, write, current);
    return { current, passed };
  };

  const conditionFailed = (write: Write, current: Item | undefined) =>
    new AwsError(
      400,
      `${ERROR_PREFIX}ConditionalCheckFailedException`,
      'The conditional request failed',
      write.ReturnValuesOnConditionCheckFailure === 'ALL_OLD' ? { Item: current } : {},
    );

  type Operation = 'Put' | 'Update' | 'Delete';

  const prepare = (operation: Operation, write: Write, current: Item | undefined) => {
    const items = table(write.TableName);
    if (operation === 'Put') {
      return { next: write.Item!, apply: () => items.set(keyOf(write.Item!), write.Item!) };
    }
    const key = keyOf(write.Key!);
    if (operation === 'Delete') return { next: undefined, apply: () => items.delete(key) };
    const next = applyUpdate(write.UpdateExpression!, write, current ?? write.Key!);
    return { next, apply: () => items.set(key, next) };
  };

  const single = (operation: Operation, write: Write) => {
    const { current, passed } = check(write);
    if (!passed) throw conditionFailed(write, current);
    const { next, apply } = prepare(operation, write, current);
    apply();
    return write.ReturnValues === 'ALL_NEW' ? { Attributes: next } : {};
  };

  const transact = (transactItems: Partial<Record<Operation, Write>>[]) => {
    const writes = transactItems.map((entry) => {
      const [operation, write] = Object.entries(entry)[0] as [Operation, Write];
      if (!['Put', 'Update', 'Delete'].includes(operation)) {
        throw new Error(`扱えない操作: ${operation}`);
      }
      return { operation, write, ...check(write) };
    });
    const keys = writes.map(
      ({ write }) => `${write.TableName}\u0000${keyOf(write.Key ?? write.Item!)}`,
    );
    if (new Set(keys).size !== keys.length) {
      throw new AwsError(400, 'com.amazon.coral.validate#ValidationException', 'duplicate item');
    }
    if (writes.some(({ passed }) => !passed)) {
      const reasons = writes.map(({ passed }) =>
        passed
          ? { Code: 'None' }
          : { Code: 'ConditionalCheckFailed', Message: 'The conditional request failed' },
      );
      throw new AwsError(
        400,
        `${ERROR_PREFIX}TransactionCanceledException`,
        `Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons
          .map(({ Code }) => Code)
          .join(', ')}]`,
        { CancellationReasons: reasons },
      );
    }
    // 途中で失敗しても一部だけ書かないように、全部を作ってから書く
    const prepared = writes.map(({ operation, write, current }) =>
      prepare(operation, write, current),
    );
    for (const { apply } of prepared) apply();
    return {};
  };

  const query = (input: QueryInput) => {
    if (
      !KEY_CONDITIONS.some((pattern) => pattern.test(input.KeyConditionExpression)) ||
      ![undefined, 'pk, sk'].includes(input.ProjectionExpression)
    ) {
      throw new Error(`扱えない query: ${input.KeyConditionExpression}`);
    }
    const sortKey = input.IndexName ? 'gsi1sk' : 'sk';
    const direction = input.ScanIndexForward === false ? -1 : 1;
    const order = (a: Item, b: Item) => {
      const [x, y] = [text(a, sortKey), text(b, sortKey)];
      return x === y ? 0 : x < y ? -direction : direction;
    };
    const matched = [...table(input.TableName).values()]
      .filter((item) => evaluateCondition(input.KeyConditionExpression, input, item))
      .sort(order);
    const start = input.ExclusiveStartKey;
    const rest = start ? matched.filter((item) => order(item, start) > 0) : matched;
    const items = rest.slice(0, input.Limit ?? rest.length);
    const last = items.at(-1);
    // 件数が Limit に達したら、続きがなくても LastEvaluatedKey が返る
    const lastKey =
      input.Limit !== undefined && items.length === input.Limit && last
        ? Object.fromEntries(
            ['pk', 'sk', ...(input.IndexName ? ['gsi1pk', 'gsi1sk'] : [])].map((name) => [
              name,
              last[name]!,
            ]),
          )
        : undefined;
    const projected = input.ProjectionExpression
      ? items.map(({ pk, sk }) => ({ pk: pk!, sk: sk! }))
      : items;
    return { Items: projected, Count: items.length, LastEvaluatedKey: lastKey };
  };

  return {
    table,
    seed: (name: string, item: Item) => table(name).set(keyOf(item), item),
    handle: (operation: string, input: unknown): object => {
      const write = input as Write;
      switch (operation) {
        case 'GetItem': {
          const item = table(write.TableName).get(keyOf(write.Key!));
          return item ? { Item: item } : {};
        }
        case 'Query':
          return query(input as QueryInput);
        case 'PutItem':
          return single('Put', write);
        case 'UpdateItem':
          return single('Update', write);
        case 'DeleteItem':
          return single('Delete', write);
        case 'TransactWriteItems':
          return transact(
            (input as { TransactItems: Partial<Record<Operation, Write>>[] }).TransactItems,
          );
        default:
          throw new Error(`扱えない操作: ${operation}`);
      }
    },
  };
};
