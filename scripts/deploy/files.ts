import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// "/" 区切りの相対 path を、順序を固定して返す
export const listFiles = (directory: string) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();

export const forEachLimited = async <T>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<unknown>,
) => {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (const item of queue) await run(item);
    }),
  );
};
