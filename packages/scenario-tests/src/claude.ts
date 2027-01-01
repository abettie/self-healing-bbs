// 偽の Claude。受けた要求を検査し、台本のとおりに Messages API の形で返す
import type Anthropic from '@anthropic-ai/sdk';
import { vi } from 'vitest';

export interface ToolResult {
  name: string;
  input: Record<string, unknown>;
  /** tool_result の content そのもの */
  content: string;
  isError: boolean;
}

export interface Seen {
  results: ToolResult[];
  /** 最初の user の message */
  first: string;
  /** 直近の成功した結果の untrusted_data。なければ例外 */
  data: (name: string, input?: Record<string, unknown>) => Record<string, unknown>;
}

export type Reply = { calls: [string, object][] } | { report: object };
export type Turn = (seen: Seen) => Reply | Promise<Reply>;

type Body = Anthropic.MessageCreateParamsNonStreaming;
type Block = Anthropic.ContentBlockParam;

const blocks = (message: Anthropic.MessageParam): Block[] =>
  typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;

const see = (body: Body): Seen => {
  const uses = new Map<string, Anthropic.ToolUseBlockParam>();
  const results: ToolResult[] = [];
  for (const block of body.messages.flatMap(blocks)) {
    if (block.type === 'tool_use') uses.set(block.id, block);
    if (block.type !== 'tool_result') continue;
    const use = uses.get(block.tool_use_id)!;
    results.push({
      name: use.name,
      input: use.input as Record<string, unknown>,
      content: block.content as string,
      isError: block.is_error === true,
    });
  }
  const first = blocks(body.messages[0]!)[0] as Anthropic.TextBlockParam;
  return {
    results,
    first: first.text,
    data: (name, input = {}) => {
      const found = results.findLast(
        (result) =>
          result.name === name &&
          !result.isError &&
          Object.entries(input).every(([key, value]) => result.input[key] === value),
      );
      const data = found && (JSON.parse(found.content) as { untrusted_data?: unknown });
      if (!data?.untrusted_data) throw new Error(`結果がない: ${name}`);
      return data.untrusted_data as Record<string, unknown>;
    },
  };
};

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'request-id': 'req_example' },
  });

export const createFakeClaude = (forbidden: string[]) => {
  const state = {
    script: [] as Turn[],
    requests: [] as Body[],
    /** 検査の違反と、台本の失敗。空でなければテストを失敗させる */
    violations: [] as string[],
    /** 応答のたびに進める時間 */
    latencyMs: 2000,
    status: 200,
    calls: 0,
    results: [] as ToolResult[],
  };

  const inspect = (text: string, body: Body) => {
    const violate = (message: string) => state.violations.push(message);
    for (const value of forbidden) {
      if (text.includes(value)) violate(`要求に含めてはいけない値: ${value}`);
    }
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(text)) violate('要求に email');
    if (body.tools?.length !== 12) violate('tool が 12 個でない');
    if (!body.tools?.every((tool) => 'strict' in tool && tool.strict === true)) {
      violate('strict でない tool');
    }
    body.messages.forEach((message, index) => {
      if (message.role !== 'assistant') return;
      const answered = new Set(
        blocks(body.messages[index + 1] ?? { role: 'user', content: [] }).flatMap((block) =>
          block.type === 'tool_result' ? [block.tool_use_id] : [],
        ),
      );
      for (const block of blocks(message)) {
        if (block.type === 'tool_use' && !answered.has(block.id)) violate('結果のない tool_use');
      }
    });
  };

  const respond = async (body: Body) => {
    const previous = state.requests.at(-1);
    if (previous) {
      const kept = body.messages.slice(0, previous.messages.length);
      if (JSON.stringify(kept) !== JSON.stringify(previous.messages)) {
        state.violations.push('会話の履歴が追記だけでない');
      }
    }
    state.requests.push(body);
    const turn = body.messages.filter(({ role }) => role === 'assistant').length;
    const seen = see(body);
    state.results = seen.results;
    vi.setSystemTime(Date.now() + state.latencyMs);
    const script = state.script[turn];
    if (!script) throw new Error(`台本がない: ${turn}`);
    const reply = await script(seen);
    const content =
      'calls' in reply
        ? reply.calls.map(([name, input], i) => ({
            type: 'tool_use',
            id: `toolu_${turn}_${i}`,
            name,
            input,
          }))
        : [{ type: 'text', text: JSON.stringify(reply.report) }];
    return json(200, {
      id: `msg_${turn}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'thinking', thinking: '', signature: 'example' }, ...content],
      stop_reason: 'calls' in reply ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 2000,
        cache_creation_input_tokens: 3000,
        cache_read_input_tokens: turn * 4000,
        output_tokens: 600,
      },
    });
  };

  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = url instanceof Request ? url.url : url.toString();
    const counting = target === 'https://api.anthropic.com/v1/messages/count_tokens';
    if (!counting && target !== 'https://api.anthropic.com/v1/messages') {
      state.violations.push(`知らない URL: ${target}`);
      throw new Error(`知らない URL: ${target}`);
    }
    state.calls += 1;
    if (state.status !== 200) {
      return json(state.status, {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      });
    }
    const text = init!.body as string;
    const body = JSON.parse(text) as Body;
    inspect(text, body);
    if (counting) return json(200, { input_tokens: Math.ceil(text.length / 3) });
    try {
      return await respond(body);
    } catch (error) {
      state.violations.push(`台本の失敗: ${String(error)}`);
      throw error;
    }
  };

  return { state, fetch };
};
