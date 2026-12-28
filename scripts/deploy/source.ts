import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import type { Context } from './context.ts';
import { step } from './errors.ts';
import { forEachLimited } from './files.ts';

// 調査で稼働中のコードを読めるように、commit ごとに複製を残す
export const copySource = ({ s3, root }: Context, bucket: string, commit: string) =>
  step('source の複製', async () => {
    const paths = execFileSync('git', ['ls-files', '-z', '--', 'apps', 'packages', 'infra'], {
      cwd: root,
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean);
    await forEachLimited(paths, 10, (path) =>
      s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `source/${commit}/${path}`,
          Body: readFileSync(join(root, path)),
          ContentType: 'text/plain; charset=utf-8',
        }),
      ),
    );
  });
