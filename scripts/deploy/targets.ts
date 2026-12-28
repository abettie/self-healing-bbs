import { GetParametersByPathCommand } from '@aws-sdk/client-ssm';
import type { Context } from './context.ts';
import { DeployError, step } from './errors.ts';

const PREFIX = '/self-healing-bbs/deploy/target';

export interface LambdaTarget {
  app: string;
  functionName: string;
}

export interface WebTarget {
  app: string;
  bucket: string;
  distributionId: string;
  config: { userPoolId: string; userPoolClientId: string };
}

export interface Targets {
  sourceBucket: string;
  lambdas: LambdaTarget[];
  webs: WebTarget[];
}

const readParameters = async ({ ssm }: Context) => {
  const parameters = new Map<string, string>();
  let token: string | undefined;
  do {
    const page = await ssm.send(
      new GetParametersByPathCommand({ Path: PREFIX, Recursive: true, NextToken: token }),
    );
    for (const { Name, Value } of page.Parameters ?? []) parameters.set(Name!, Value!);
    token = page.NextToken;
  } while (token);
  return parameters;
};

const parse = (name: string, value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    // parse のエラーの message には値が入る
    throw new DeployError(`${name} が JSON ではありません`);
  }
};

// 改行を含む値は add-mask で隠しきれないので受け付けない
const text = (name: string, object: unknown, key: string) => {
  const value = (object as Record<string, unknown> | null)?.[key];
  if (typeof value !== 'string' || !/^[^\r\n]+$/.test(value)) {
    throw new DeployError(`${name} の ${key} が不正です`);
  }
  return value;
};

export const readTargets = async (context: Context): Promise<Targets> => {
  const parameters = await step('デプロイ先の読み込み', () => readParameters(context));
  let sourceBucket: string | undefined;
  const lambdas: LambdaTarget[] = [];
  const webs: WebTarget[] = [];

  for (const [name, value] of [...parameters].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const match = /^(?:(source)|(lambda|web)\/([a-z0-9-]+))$/.exec(name.slice(PREFIX.length + 1));
    if (!match) throw new DeployError(`${name} は未知の parameter です`);
    const [, source, kind, app = ''] = match;
    const json = parse(name, value);
    if (source) {
      sourceBucket = text(name, json, 'bucket');
    } else if (kind === 'lambda') {
      lambdas.push({ app, functionName: text(name, json, 'functionName') });
    } else {
      const config = (json as { config?: unknown } | null)?.config;
      webs.push({
        app,
        bucket: text(name, json, 'bucket'),
        distributionId: text(name, json, 'distributionId'),
        config: {
          userPoolId: text(name, config, 'userPoolId'),
          userPoolClientId: text(name, config, 'userPoolClientId'),
        },
      });
    }
  }
  if (!sourceBucket) throw new DeployError(`${PREFIX}/source がありません`);

  // 公開される GitHub の log に値が出ないようにする
  for (const value of [
    sourceBucket,
    ...webs.flatMap((web) => [web.bucket, web.distributionId, ...Object.values(web.config)]),
  ]) {
    context.log(`::add-mask::${value}`);
  }
  return { sourceBucket, lambdas, webs };
};
