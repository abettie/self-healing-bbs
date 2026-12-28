import { SSMProvider } from '@aws-lambda-powertools/parameters/ssm';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { z } from 'zod';
import { ProbeError } from './probe-error';

export interface Credentials {
  username: string;
  password: string;
}

const schema = z.object({ username: z.string().min(1), password: z.string().min(1) });

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    // parse のエラーの message には値が入るので、引き継がない
    return undefined;
  }
};

export const createGetCredentials = ({
  ssmClient,
  name,
}: {
  ssmClient: SSMClient;
  name: string;
}): (() => Promise<Credentials>) => {
  const provider = new SSMProvider({ awsSdkV3Client: ssmClient });

  return async () => {
    // 毎分の復号で KMS の無料枠を使い切らないように cache する
    const value = await provider.get(name, { decrypt: true, maxAge: 600 });
    const parsed = schema.safeParse(parseJson(value ?? ''));
    if (!parsed.success) {
      throw new ProbeError('credentials', 'credentials are not registered or invalid');
    }
    return parsed.data;
  };
};
