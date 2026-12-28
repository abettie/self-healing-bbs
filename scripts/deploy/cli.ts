import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import type { Context } from './context.ts';
import { deploy } from './deploy.ts';
import { DeployError, describeError } from './errors.ts';
import { rollback } from './rollback.ts';

const main = async () => {
  const { env } = process;
  const context: Context = {
    ssm: new SSMClient(),
    lambda: new LambdaClient(),
    s3: new S3Client(),
    cloudfront: new CloudFrontClient(),
    root: fileURLToPath(new URL('../..', import.meta.url)),
    now: () => new Date(),
    log: (line) => console.log(line),
    summary: (markdown) => {
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
    },
  };

  switch (process.argv[2]) {
    case 'deploy':
      return deploy(context, {
        commit: env.GITHUB_SHA ?? '',
        eventName: env.GITHUB_EVENT_NAME ?? '',
      });
    case 'rollback':
      return rollback(context, { app: env.APP ?? '', version: env.VERSION ?? '' });
    default:
      throw new DeployError('引数は deploy か rollback を指定してください');
  }
};

try {
  await main();
} catch (error) {
  // Actions の log は公開されるので、stack や AWS のエラーの message は出さない
  console.log(`::error::${describeError(error)}`);
  process.exitCode = 1;
}
