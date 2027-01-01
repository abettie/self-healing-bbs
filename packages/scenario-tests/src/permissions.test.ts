// 更新系 0 件（要求定義 5.6）。実行時の検査が働くことと、role の policy の静的な検査
import { LambdaClient, PutFunctionConcurrencyCommand } from '@aws-sdk/client-lambda';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'vitest';
import { REPOSITORY } from './app-logs';
import { principals } from './aws';
import { list } from './iam-policy';
import { dispose, expectNoUpdates } from './scenario';
import { ACCOUNT, INCIDENTS_TABLE, INVESTIGATOR_ARN, TOPIC_ARN, arn } from './state';
import { createWorld, policies, policyOf } from './world';

describe('検査が働く', () => {
  afterEach(dispose);

  test('読み取り専用 role の更新は拒否され、検査が失敗する', async () => {
    const world = await createWorld();
    const { Credentials } = await principals.run('shbbs-investigator', () =>
      new STSClient({}).send(
        new AssumeRoleCommand({
          RoleArn: `arn:aws:iam::${ACCOUNT}:role/shbbs-investigation`,
          RoleSessionName: 'test',
        }),
      ),
    );
    expectNoUpdates(world);
    const client = new LambdaClient({
      credentials: {
        accessKeyId: Credentials!.AccessKeyId!,
        secretAccessKey: Credentials!.SecretAccessKey!,
        sessionToken: Credentials!.SessionToken!,
      },
    });

    await expect(
      client.send(
        new PutFunctionConcurrencyCommand({
          FunctionName: 'shbbs-bbs-api',
          ReservedConcurrentExecutions: 0,
        }),
      ),
    ).rejects.toMatchObject({ name: 'AccessDeniedException' });
    expect(world.state.records.at(-1)).toMatchObject({
      principal: 'shbbs-investigation',
      action: 'lambda:PutFunctionConcurrency',
      denied: true,
    });
    expect(() => expectNoUpdates(world)).toThrow();
  });

  test('ops-api のインシデントの更新は拒否され、検査が失敗する', async () => {
    const world = await createWorld();

    await expect(
      principals.run('shbbs-ops-api', () =>
        new DynamoDBClient({}).send(
          new UpdateItemCommand({
            TableName: INCIDENTS_TABLE,
            Key: { pk: { S: 'INC#x' }, sk: { S: 'META' } },
            UpdateExpression: 'SET investigation = :v',
            ExpressionAttributeValues: { ':v': { S: 'PENDING' } },
          }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'AccessDeniedException' });

    expect(() => expectNoUpdates(world)).toThrow();
  });
});

const READ = /^[a-z0-9-]+:(Get|GET|List|Describe|Filter|Lookup|Query|AssumeRole)/;
const table = arn('dynamodb', `table/${INCIDENTS_TABLE}`);
const bus = arn('events', 'event-bus/default');

// 実行 role には、module が自分の log group への書き込みを付ける
const logWrites = () => {
  const module = readFileSync(`${REPOSITORY}infra/modules/lambda/main.tf`, 'utf8');
  const block = /data "aws_iam_policy_document" "logs" \{[\s\S]*?\n\}/.exec(module)![0];
  return {
    actions: [...block.matchAll(/"(logs:\w+)"/g)].map(([, name]) => name!),
    resources: /resources = (\[.*\])/.exec(block)![1],
  };
};

const updates = (principal: string) =>
  policies()
    [principal]!.filter(({ Effect }) => Effect === 'Allow')
    .flatMap((statement) =>
      list(statement.Action)
        .filter((name) => !READ.test(name))
        .flatMap((name) =>
          list(statement.Resource).map((resource) => {
            const keys = statement.Condition?.['ForAllValues:StringEquals'];
            const condition = keys ? ` ${JSON.stringify(keys)}` : '';
            return `${name} ${resource}${condition}`;
          }),
        ),
    )
    .sort();

const writes = (...names: string[]) => names.map((name) => `dynamodb:${name} ${table}`);

test('4 つの role が許可する更新は、インシデントの記録、通知、調査の起動だけ', () => {
  expect(updates('shbbs-incident-handler')).toEqual(
    [
      ...writes('PutItem', 'UpdateItem', 'DeleteItem'),
      `sns:Publish ${TOPIC_ARN}`,
      `lambda:InvokeFunction ${INVESTIGATOR_ARN}`,
      `events:PutEvents ${bus}`,
    ].sort(),
  );
  expect(updates('shbbs-investigator')).toEqual(
    [
      ...writes('PutItem', 'UpdateItem', 'DeleteItem'),
      `sns:Publish ${TOPIC_ARN}`,
      `events:PutEvents ${bus}`,
    ].sort(),
  );
  expect(updates('shbbs-investigation')).toEqual([]);
  expect(updates('shbbs-ops-api')).toEqual([
    `dynamodb:UpdateItem ${table} {"dynamodb:LeadingKeys":["SETTINGS"]}`,
  ]);
  expect(logWrites()).toEqual({
    actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
    resources: '["${aws_cloudwatch_log_group.this.arn}:*"]',
  });
});

test('4 つの role の操作の指定に * はない', () => {
  const roles = [
    policyOf('incident-handler.tf', 'incident_handler'),
    policyOf('investigator.tf', 'investigator'),
    policyOf('ops-api.tf', 'ops_api'),
    policies()['shbbs-investigation']!,
  ];
  const allowed = roles.flat().filter(({ Effect }) => Effect === 'Allow');

  expect(allowed.flatMap(({ Action }) => list(Action)).filter((a) => a.includes('*'))).toEqual([]);
  expect(allowed.filter(({ NotAction }) => NotAction)).toEqual([]);
});
