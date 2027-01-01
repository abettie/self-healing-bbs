import type { z } from 'zod';
import type { ToolClients } from './clients';
import type { InvestigationTargets } from './targets';

export interface ToolContext {
  clients: ToolClients;
  targets: InvestigationTargets;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  signal: AbortSignal;
}

export interface ToolOutput {
  data: Record<string, unknown>;
  /** 結果が長いときに、後ろから減らせる一覧 */
  items?: { key: string; values: unknown[] };
  notes?: string[];
  truncated?: boolean;
  omittedItems?: number;
}

export interface Tool {
  name: string;
  description: string;
  schema: z.ZodType;
  timeoutMs: number;
  /** 文字列の 1 項目の上限。省くと既定値 */
  maxStringLength?: number;
  run: (input: unknown, context: ToolContext) => Promise<ToolOutput>;
}

export const defineTool = <S extends z.ZodType>(
  tool: Omit<Tool, 'schema' | 'run' | 'timeoutMs'> & {
    schema: S;
    timeoutMs?: number;
    run: (input: z.output<S>, context: ToolContext) => Promise<ToolOutput>;
  },
): Tool => ({ timeoutMs: 20_000, ...tool, run: tool.run as Tool['run'] });

/** 想定内の失敗。message には固定の文か、検証した値だけを入れる。 */
export class ToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ToolError';
  }
}
