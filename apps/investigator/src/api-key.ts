import { SSMProvider } from '@aws-lambda-powertools/parameters/ssm';
import type { SSMClient } from '@aws-sdk/client-ssm';

export const createGetApiKey = ({
  ssmClient,
  name,
}: {
  ssmClient: SSMClient;
  name: string;
}): (() => Promise<string>) => {
  const provider = new SSMProvider({ awsSdkV3Client: ssmClient });
  // 値は memory にだけ置く
  return async () => (await provider.get(name, { decrypt: true, maxAge: 300 })) ?? '';
};
