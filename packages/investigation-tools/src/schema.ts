import { z } from 'zod';
import { ToolError } from './tool';

// strict の tool use では 400 になる keyword。範囲は description に書き、zod で検証する
const UNSUPPORTED = new Set([
  '$schema',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'maxItems',
  'uniqueItems',
]);

const strip = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(strip);
  if (typeof node !== 'object' || node === null) return node;
  const schema = node as Record<string, unknown>;
  // 項目が無い object にも required を付ける
  const required = schema.type === 'object' && !schema.required ? { required: [] } : {};
  return Object.fromEntries(
    Object.entries({ ...schema, ...required })
      .filter(([key, value]) => {
        if (UNSUPPORTED.has(key)) return false;
        if (key === 'minItems') return value === 0 || value === 1;
        // date-time の pattern は複雑なので、format だけにする
        if (key === 'pattern') return schema.format === undefined;
        return true;
      })
      .map(([key, value]) => [key, strip(value)]),
  );
};

export const toInputSchema = (schema: z.ZodType) =>
  strip(z.toJSONSchema(schema)) as Record<string, unknown>;

export const isoTime = (description: string) => z.iso.datetime().describe(description);

export const endTime = z.iso
  .datetime()
  .nullable()
  .describe('期間の終わり（ISO 8601 の UTC）。null は現在');

const HOUR = 3_600_000;

export const timeRange = (
  input: { start_time: string; end_time: string | null },
  now: number,
  { maxAgeDays, maxHours }: { maxAgeDays: number; maxHours: number },
) => {
  const start = Date.parse(input.start_time);
  const end = input.end_time === null ? now : Math.min(Date.parse(input.end_time), now);
  const invalid = (reason: string) => new ToolError('invalid_input', reason);
  if (start >= end) throw invalid('start_time は end_time と現在より前にしてください');
  if (start < now - maxAgeDays * 24 * HOUR) {
    throw invalid(`start_time は ${maxAgeDays} 日前までです`);
  }
  if (end - start > maxHours * HOUR) throw invalid(`期間は ${maxHours} 時間以内です`);
  return { start, end };
};
