import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createIncidentAdminStore } from '@self-healing-bbs/incident-store';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const terraform = read('../../../infra/ops-api.tf');
const policy = terraform.slice(
  terraform.indexOf('data "aws_iam_policy_document" "ops_api"'),
  terraform.indexOf('resource "aws_iam_role_policy" "ops_api"'),
);
const statements = policy.split(/^ {2}statement \{$/m).slice(1);
const conditions = [...policy.matchAll(/condition \{([^}]*)\}/g)].map(([, body]) =>
  Object.fromEntries(
    [...body!.matchAll(/(\w+)\s*=\s*(.+)/g)].map(([, name, value]) => [name!, value!] as const),
  ),
);
const leadingKey = 'SETTINGS';

test('実行 role の権限は、読み取りと設定の item の更新だけ', () => {
  const actions = statements.map((statement) =>
    [...statement.matchAll(/"([a-z]+:[A-Za-z*]+)"/g)]
      .map(([, action]) => action)
      .filter((action) => action !== 'dynamodb:LeadingKeys'),
  );

  expect(actions).toEqual([
    ['dynamodb:GetItem', 'dynamodb:Query'],
    ['dynamodb:Query'],
    ['dynamodb:UpdateItem'],
  ]);
  expect(policy.match(/resources = \[.*\]/g)).toEqual([
    'resources = [aws_dynamodb_table.incidents.arn]',
    'resources = ["${aws_dynamodb_table.incidents.arn}/index/gsi1"]',
    'resources = [aws_dynamodb_table.incidents.arn]',
  ]);
  expect(statements[2]!.match(/condition \{/g)).toHaveLength(2);
  expect(conditions).toEqual([
    {
      test: '"ForAllValues:StringEquals"',
      variable: '"dynamodb:LeadingKeys"',
      values: `["${leadingKey}"]`,
    },
    { test: '"Null"', variable: '"dynamodb:LeadingKeys"', values: '["false"]' },
  ]);
  expect(terraform.match(/resource "aws_iam_role_policy" /g)).toHaveLength(1);
  expect(terraform).not.toMatch(/policy_attachment|managed_policy_arns|inline_policy/);
});

test('掲示板の投稿と掲示板 API を参照しない', () => {
  expect(terraform).not.toMatch(/posts|bbs_api|bbs-api/);
  const sources = readdirSync(new URL('.', import.meta.url), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => read(`./${name}`));
  for (const text of [...sources, read('../package.json')]) {
    expect(text).not.toMatch(/bbs-api|POSTS_/);
  }
});

test('store が更新する item の pk は、権限の条件と同じ', async () => {
  const bodies: string[] = [];
  const client = new DynamoDBClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    requestHandler: {
      handle: (request: { body: string }) => {
        bodies.push(request.body);
        return Promise.resolve({
          response: { statusCode: 200, headers: {}, body: Buffer.from('{}') },
        });
      },
    },
  });
  const store = createIncidentAdminStore({
    client: DynamoDBDocumentClient.from(client),
    tableName: 'incidents',
  });

  await store.setInvestigationEnabled({
    enabled: false,
    expectedVersion: null,
    updatedBy: 'boss',
    now: new Date(),
  });

  expect(bodies).toHaveLength(1);
  expect(JSON.parse(bodies[0]!)).toMatchObject({ Key: { pk: { S: leadingKey } } });
});
