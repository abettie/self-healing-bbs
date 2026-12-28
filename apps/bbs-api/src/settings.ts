import { SSMProvider } from '@aws-lambda-powertools/parameters/ssm';
import { awsClientConfig, SafeError } from '@self-healing-bbs/shared';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { z } from 'zod';

export class AppConfigError extends SafeError {}

export interface Settings {
  titleMaxLength: number;
  bodyMaxLength: number;
}

// Number() が受け付ける "0x10"、"1e3"、空文字などを先に除く
const integerUpTo = (max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().min(1).max(max));

const LIMITS = { 'title-max-length': 200, 'body-max-length': 10000 } as const;

const schema = z.object({
  'title-max-length': integerUpTo(LIMITS['title-max-length']),
  'body-max-length': integerUpTo(LIMITS['body-max-length']),
});

export const createGetSettings = ({
  ssmClient,
  path,
}: {
  ssmClient?: SSMClient;
  path: string | undefined;
}): (() => Promise<Settings>) => {
  const provider = new SSMProvider(
    ssmClient ? { awsSdkV3Client: ssmClient } : { clientConfig: awsClientConfig },
  );

  return async () => {
    if (!path) throw new AppConfigError('CONFIG_PATH is not set');

    const values = (await provider.getMultiple(path, { maxAge: 60 })) ?? {};
    const parsed = schema.safeParse(values);
    if (!parsed.success) {
      const reasons = [...new Set(parsed.error.issues.map((issue) => issue.path[0]))].map((key) => {
        const name = key as keyof typeof LIMITS;
        return values[name] === undefined
          ? `${name} is missing`
          : `${name} must be an integer from 1 to ${LIMITS[name]}`;
      });
      // 値は message に入れない
      throw new AppConfigError(`Invalid application config: ${reasons.join(', ')}`);
    }
    return {
      titleMaxLength: parsed.data['title-max-length'],
      bodyMaxLength: parsed.data['body-max-length'],
    };
  };
};

export const getSettings = createGetSettings({ path: process.env.CONFIG_PATH });
