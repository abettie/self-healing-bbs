import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const terraform = readFileSync(new URL('../../../infra/investigator.tf', import.meta.url), 'utf8');
const policy = terraform.slice(
  terraform.indexOf('data "aws_iam_policy_document" "investigator"'),
  terraform.indexOf('resource "aws_iam_role_policy" "investigator"'),
);

test('実行 role の権限は、設計書の表のとおり', () => {
  const actions = [...policy.matchAll(/"([a-z]+:[A-Za-z*]+)"/g)].map(([, action]) => action);

  expect(actions).toEqual([
    'dynamodb:GetItem',
    'dynamodb:PutItem',
    'dynamodb:UpdateItem',
    'dynamodb:DeleteItem',
    'ssm:GetParameter',
    'sts:AssumeRole',
    'sns:Publish',
    'events:PutEvents',
  ]);
  expect(policy.match(/resources = \[.*\]/g)).toEqual([
    'resources = [aws_dynamodb_table.incidents.arn]',
    'resources = [aws_ssm_parameter.secret["secret/claude-api-key"].arn]',
    'resources = [aws_iam_role.investigation.arn]',
    'resources = [aws_sns_topic.notifications.arn]',
    'resources = [local.default_event_bus_arn]',
  ]);
  expect(terraform.match(/resource "aws_iam_role_policy" /g)).toHaveLength(1);
  expect(terraform).not.toMatch(/policy_attachment|managed_policy_arns|inline_policy/);
});
