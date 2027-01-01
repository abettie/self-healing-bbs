// 偽の table が、条件の不成立と transaction の取り消しを起こすことを確かめる
import { expect, test } from 'vitest';
import { createDynamoDb } from './dynamodb';

const key = { pk: { S: 'a' }, sk: { S: 'b' } };
const put = (extra: object = {}) => ({
  TableName: 't',
  Item: key,
  ConditionExpression: 'attribute_not_exists(pk)',
  ...extra,
});

test('条件が成り立たない書き込みは失敗し、何も変えない', () => {
  const db = createDynamoDb();
  db.handle('PutItem', put());

  expect(() => db.handle('PutItem', put())).toThrow('The conditional request failed');
  expect(() =>
    db.handle('UpdateItem', {
      TableName: 't',
      Key: { pk: { S: 'x' }, sk: { S: 'y' } },
      UpdateExpression: 'SET lease = :n',
      ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(lease) OR lease < :n)',
      ExpressionAttributeValues: { ':n': { N: '1' } },
    }),
  ).toThrow('The conditional request failed');
  expect([...db.table('t').values()]).toEqual([key]);
});

test('1 つでも条件が成り立たない transaction は、全部を書かない', () => {
  const db = createDynamoDb();
  db.handle('PutItem', put());
  const other = { TableName: 't', Item: { pk: { S: 'c' }, sk: { S: 'd' } } };

  expect(() =>
    db.handle('TransactWriteItems', { TransactItems: [{ Put: other }, { Put: put() }] }),
  ).toThrow('[None, ConditionalCheckFailed]');
  expect([...db.table('t').values()]).toEqual([key]);
});

test('知らない式は例外にする', () => {
  const db = createDynamoDb();

  expect(() => db.handle('PutItem', put({ ConditionExpression: 'size(pk) > :n' }))).toThrow();
});
