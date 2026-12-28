import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import type { Context } from './context.ts';
import { DeployError, step } from './errors.ts';
import { forEachLimited, listFiles } from './files.ts';
import type { WebTarget } from './targets.ts';

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
};

const contentType = (path: string) => {
  const type = CONTENT_TYPES[extname(path)];
  if (!type) throw new DeployError(`ContentType が決められない file があります: ${path}`);
  return type;
};

// AWS を変える前に呼び、置けない file があれば失敗させる
export const listWebFiles = (directory: string) => {
  // config.json は target から作る
  const files = listFiles(directory).filter((path) => path !== 'config.json');
  files.forEach(contentType);
  return files;
};

export const deployWeb = (
  { s3, cloudfront, root, now }: Context,
  { app, bucket, distributionId, config }: WebTarget,
  commit: string,
) =>
  step(`${app} の配置`, async () => {
    const directory = join(root, 'apps', app, 'dist');
    const files = listWebFiles(directory);
    const assets = files.filter((path) => path.startsWith('assets/'));
    const others = files.filter((path) => !path.startsWith('assets/') && path !== 'index.html');

    const put = (path: string, cacheControl: string, body?: string) =>
      s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: path,
          Body: body ?? readFileSync(join(directory, path)),
          ContentType: path === 'config.json' ? 'application/json' : contentType(path),
          CacheControl: cacheControl,
        }),
      );

    // index.html が参照するものを先に置く。古い画面のために、古い asset は消さない
    await forEachLimited(assets, 10, (path) => put(path, 'public, max-age=31536000, immutable'));
    await forEachLimited(others, 10, (path) => put(path, 'no-cache'));
    await put('config.json', 'no-cache', JSON.stringify(config));
    await put('index.html', 'no-cache');

    const paths = [...others, 'config.json', 'index.html'].map((path) => encodeURI(`/${path}`));
    await cloudfront.send(
      new CreateInvalidationCommand({
        DistributionId: distributionId,
        InvalidationBatch: {
          CallerReference: `${commit}-${now().getTime()}`,
          Paths: { Quantity: paths.length, Items: paths },
        },
      }),
    );
  });
