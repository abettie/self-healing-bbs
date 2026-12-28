// テスト用。client の send を差し替えて、AWS の状態を memory で持つ
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import type { Context } from './context.ts';

export interface Call {
  operation: string;
  input: Record<string, unknown>;
}

interface FakeFunction {
  sha: string;
  versions: string[];
  live: string;
  weights?: Record<string, number>;
}

const TARGET = '/self-healing-bbs/deploy/target';
export const historyKey = (app: string) => `/self-healing-bbs/deploy/history/${app}`;

export const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

export const createRepository = () => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-test-'));
  writeFiles(root, {
    'apps/bbs-api/src/index.ts': 'export {};',
    'infra/main.tf': '',
    'docs/readme.md': '',
    'apps/bbs-api/dist/index.mjs': 'export const handler = 1;',
    'apps/bbs-web/dist/index.html': '<html></html>',
    'apps/bbs-web/dist/favicon.svg': '<svg/>',
    'apps/bbs-web/dist/assets/index-a.js': '',
    'apps/bbs-web/dist/assets/index-a.css': '',
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', 'apps/bbs-api/src', 'infra', 'docs'], { cwd: root });
  return root;
};

export const createFake = (root: string, apps: string[] = ['bbs-api']) => {
  const parameters = new Map<string, string>([
    [`${TARGET}/source`, JSON.stringify({ bucket: 'artifact-secret' })],
    [
      `${TARGET}/web/bbs-web`,
      JSON.stringify({
        bucket: 'web-secret',
        distributionId: 'DIST-SECRET',
        config: { userPoolId: 'pool_secret', userPoolClientId: 'client-secret' },
      }),
    ],
  ]);
  const functions = new Map<string, FakeFunction>();
  for (const app of apps) {
    parameters.set(`${TARGET}/lambda/${app}`, JSON.stringify({ functionName: `fn-${app}` }));
    parameters.set(historyKey(app), '{}');
    functions.set(`fn-${app}`, { sha: 'placeholder', versions: [], live: '$LATEST' });
  }
  const parameterHistory = new Map<string, string[]>();
  const calls: Call[] = [];
  const logs: string[] = [];
  const summaries: string[] = [];
  const state: { fail?: (call: Call) => boolean; pageSize: number } = { pageSize: 10 };

  const respond = ({ operation, input }: Call): object => {
    const name = input.Name as string;
    const fn = functions.get(input.FunctionName as string)!;
    const page = <T>(items: T[]) => {
      const start = Number(input.NextToken ?? 0);
      const end = start + state.pageSize;
      return { items: items.slice(start, end), next: end < items.length ? String(end) : undefined };
    };
    switch (operation) {
      case 'GetParametersByPath': {
        const all = [...parameters].filter(([key]) => key.startsWith(`${TARGET}/`));
        const { items, next } = page(all);
        return { Parameters: items.map(([Name, Value]) => ({ Name, Value })), NextToken: next };
      }
      case 'GetParameter':
        return { Parameter: { Value: parameters.get(name) } };
      case 'GetParameterHistory': {
        const { items, next } = page(parameterHistory.get(name) ?? []);
        return { Parameters: items.map((Value) => ({ Value })), NextToken: next };
      }
      case 'PutParameter':
        parameters.set(name, input.Value as string);
        parameterHistory.set(name, [...(parameterHistory.get(name) ?? []), input.Value as string]);
        return {};
      case 'GetFunctionConfiguration': {
        const qualifier = input.Qualifier as string | undefined;
        if (qualifier && Number(qualifier) > fn.versions.length) {
          throw Object.assign(new Error('arn:aws:lambda:secret'), {
            name: 'ResourceNotFoundException',
            $metadata: { httpStatusCode: 404 },
          });
        }
        return { CodeSha256: fn.sha, State: 'Active', LastUpdateStatus: 'Successful' };
      }
      case 'UpdateFunctionCode':
        fn.sha = createHash('sha256')
          .update(input.ZipFile as Uint8Array)
          .digest('base64');
        return {};
      case 'PublishVersion':
        if (fn.versions.at(-1) !== fn.sha) fn.versions.push(fn.sha);
        return { Version: String(fn.versions.length) };
      case 'GetAlias':
        return {
          FunctionVersion: fn.live,
          RoutingConfig: fn.weights && { AdditionalVersionWeights: fn.weights },
        };
      case 'UpdateAlias':
        fn.live = input.FunctionVersion as string;
        fn.weights = undefined;
        return {};
      case 'PutObject':
      case 'CreateInvalidation':
        return {};
      default:
        throw new Error(`未対応: ${operation}`);
    }
  };

  const send = (command: { constructor: { name: string }; input: object }) => {
    const call = {
      operation: command.constructor.name.replace(/Command$/, ''),
      input: command.input as Record<string, unknown>,
    };
    calls.push(call);
    if (state.fail?.(call)) {
      return Promise.reject(
        Object.assign(new Error('arn:aws:lambda:secret web-secret'), {
          name: 'AccessDeniedException',
          $metadata: { httpStatusCode: 403 },
        }),
      );
    }
    try {
      return Promise.resolve(respond(call));
    } catch (error) {
      return Promise.reject(error as Error);
    }
  };
  const fake = <T extends object>(client: T) => Object.assign(client, { send });

  const context: Context = {
    ssm: fake(new SSMClient({ region: 'ap-northeast-1' })),
    lambda: fake(new LambdaClient({ region: 'ap-northeast-1' })),
    s3: fake(new S3Client({ region: 'ap-northeast-1' })),
    cloudfront: fake(new CloudFrontClient({ region: 'ap-northeast-1' })),
    root,
    now: () => new Date('2026-12-28T00:00:00.000Z'),
    log: (line) => logs.push(line),
    summary: (markdown) => summaries.push(markdown),
  };

  return {
    context,
    parameters,
    parameterHistory,
    functions,
    calls,
    logs,
    summaries,
    state,
    history: (app = 'bbs-api') =>
      JSON.parse(parameters.get(historyKey(app))!) as Record<string, unknown>,
    // 読み取りを除いた、AWS を変える呼び出し
    changes: () => calls.filter(({ operation }) => !/^(Get|List)/.test(operation)),
  };
};
