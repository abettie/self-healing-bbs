import { ApiGatewayV2Client } from '@aws-sdk/client-apigatewayv2';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { IAMClient } from '@aws-sdk/client-iam';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';

const REGION = 'ap-northeast-1';
const GLOBAL_REGION = 'us-east-1';
const REFRESH_BEFORE_MS = 5 * 60_000;

const transport = {
  maxAttempts: 3,
  requestHandler: { connectionTimeout: 1000, requestTimeout: 8000, throwOnRequestTimeout: true },
};

interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

const assumedRole = (roleArn: string) => {
  const sts = new STSClient({ ...transport, region: REGION });
  let cached: Credentials | undefined;
  let pending: Promise<Credentials> | undefined;

  const assume = async (): Promise<Credentials> => {
    const { Credentials: issued } = await sts.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: 'shbbs-investigation',
        DurationSeconds: 1800,
      }),
    );
    cached = {
      accessKeyId: issued!.AccessKeyId!,
      secretAccessKey: issued!.SecretAccessKey!,
      sessionToken: issued!.SessionToken!,
      expiration: issued!.Expiration!,
    };
    return cached;
  };

  return (): Promise<Credentials> => {
    if (cached && cached.expiration.getTime() - Date.now() > REFRESH_BEFORE_MS) {
      return Promise.resolve(cached);
    }
    pending ??= assume().finally(() => {
      pending = undefined;
    });
    return pending;
  };
};

export const createToolClients = (roleArn: string) => {
  // 空のまま進むと、読み取り専用でない実行 role の権限で呼んでしまう
  if (!roleArn) throw new Error('読み取り専用 role の ARN がありません');
  const config = { ...transport, region: REGION, credentials: assumedRole(roleArn) };
  const global = { ...config, region: GLOBAL_REGION };

  return {
    logs: new CloudWatchLogsClient(config),
    cloudwatch: new CloudWatchClient(config),
    lambda: new LambdaClient(config),
    ssm: new SSMClient(config),
    iam: new IAMClient(config),
    apigateway: new ApiGatewayV2Client(config),
    cloudfront: new CloudFrontClient(global),
    s3: new S3Client(config),
    cloudtrail: {
      tokyo: new CloudTrailClient(config),
      usEast1: new CloudTrailClient(global),
    },
  };
};

export type ToolClients = ReturnType<typeof createToolClients>;
