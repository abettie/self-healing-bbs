import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GetAliasCommand,
  GetFunctionConfigurationCommand,
  PublishVersionCommand,
  UpdateAliasCommand,
  UpdateFunctionCodeCommand,
  waitUntilFunctionUpdated,
  waitUntilPublishedVersionActive,
} from '@aws-sdk/client-lambda';
import { zipSync } from 'fflate';
import type { Context } from './context.ts';
import { step } from './errors.ts';
import { listFiles } from './files.ts';
import type { LambdaTarget } from './targets.ts';

const ALIAS = 'live';
const MAX_WAIT_SECONDS = 300;

// 同じ中身なら同じ bytes にする（zip の時刻は local time で書かれるので、local time で固定する）
export const zipDirectory = (directory: string) =>
  zipSync(
    Object.fromEntries(
      listFiles(directory).map((path) => [path, readFileSync(join(directory, path))]),
    ),
    { mtime: new Date(1980, 0, 2) },
  );

export const publishVersion = (
  { lambda }: Context,
  { app, functionName }: LambdaTarget,
  zip: Uint8Array,
) =>
  step(`${app} の version の発行`, async () => {
    const FunctionName = functionName;
    const waiter = { client: lambda, maxWaitTime: MAX_WAIT_SECONDS };
    const sha256 = createHash('sha256').update(zip).digest('base64');

    await waitUntilFunctionUpdated(waiter, { FunctionName });
    const current = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName }));
    if (current.CodeSha256 !== sha256) {
      await lambda.send(new UpdateFunctionCodeCommand({ FunctionName, ZipFile: zip }));
      await waitUntilFunctionUpdated(waiter, { FunctionName });
    }
    // コードも設定も前の version と同じなら、同じ番号が返る
    const { Version } = await lambda.send(
      new PublishVersionCommand({ FunctionName, CodeSha256: sha256 }),
    );
    await waitUntilPublishedVersionActive(waiter, { FunctionName, Qualifier: Version });
    return Version!;
  });

export const getLive = ({ lambda }: Context, { app, functionName }: LambdaTarget) =>
  step(`${app} の alias の確認`, async () => {
    const alias = await lambda.send(
      new GetAliasCommand({ FunctionName: functionName, Name: ALIAS }),
    );
    return {
      version: alias.FunctionVersion!,
      weighted: Object.keys(alias.RoutingConfig?.AdditionalVersionWeights ?? {}).length > 0,
    };
  });

export const switchLive = (
  { lambda }: Context,
  { app, functionName }: LambdaTarget,
  version: string,
) =>
  step(`${app} の alias の切り替え`, () =>
    lambda.send(
      new UpdateAliasCommand({
        FunctionName: functionName,
        Name: ALIAS,
        FunctionVersion: version,
        RoutingConfig: { AdditionalVersionWeights: {} },
      }),
    ),
  );

export const assertVersionExists = (
  { lambda }: Context,
  { app, functionName }: LambdaTarget,
  version: string,
) =>
  step(`${app} の version ${version} の確認`, () =>
    lambda.send(
      new GetFunctionConfigurationCommand({ FunctionName: functionName, Qualifier: version }),
    ),
  );
