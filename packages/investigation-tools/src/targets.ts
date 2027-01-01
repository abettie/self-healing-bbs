import { z } from 'zod';

const text = z.string().min(1);

// infra/investigation-role.tf の local.investigation_targets と同じ形
export const targetsSchema = z.strictObject({
  roleArn: text,
  logGroups: z.strictObject({ bbs_api: text, bbs_api_access: text, probe: text }),
  functions: z.strictObject({ 'bbs-api': text, probe: text }),
  bbsApiRoleName: text,
  apiId: text,
  distributionId: text,
  artifactBucket: text,
  configPath: text,
  configNames: z.array(text),
  historyPath: text,
  // 空の一覧を DescribeAlarms に渡すと、すべてのアラームが返る
  alarmNames: z.array(text).min(1),
});

export type InvestigationTargets = z.infer<typeof targetsSchema>;

export const parseTargets = (json: string | undefined): InvestigationTargets => {
  let value: unknown;
  try {
    value = JSON.parse(json ?? '');
  } catch {
    throw new Error('調査の対象の一覧が JSON ではありません');
  }
  const parsed = targetsSchema.safeParse(value);
  if (!parsed.success) {
    const keys = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`調査の対象の一覧の形が不正です: ${keys.join(', ')}`);
  }
  return parsed.data;
};
