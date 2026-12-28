import type { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import type { S3Client } from '@aws-sdk/client-s3';
import type { SSMClient } from '@aws-sdk/client-ssm';

export interface Context {
  ssm: SSMClient;
  lambda: LambdaClient;
  s3: S3Client;
  cloudfront: CloudFrontClient;
  root: string;
  now: () => Date;
  log: (line: string) => void;
  summary: (markdown: string) => void;
}
