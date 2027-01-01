export const MODELS = ['claude-opus-5-6', 'claude-haiku-5-5'] as const;
export type Model = (typeof MODELS)[number];

export interface TokenUsage {
  input_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens: number;
}

// 1 token あたりの nano USD（100 万 token あたりの USD の 1000 倍）。整数で持ち、丸めの誤差を防ぐ
interface Price {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

const OPUS: Price = { input: 4000, cacheWrite: 5000, cacheRead: 200, output: 20_000 };
const HAIKU: Price = { input: 100, cacheWrite: 125, cacheRead: 10, output: 500 };
const HAIKU_LONG: Price = { input: 500, cacheWrite: 625, cacheRead: 50, output: 2500 };
const HAIKU_LONG_THRESHOLD = 100_000;

const priceOf = (model: Model, inputTotal: number): Price => {
  if (model === 'claude-opus-5-6') return OPUS;
  return inputTotal > HAIKU_LONG_THRESHOLD ? HAIKU_LONG : HAIKU;
};

const toMicroUsd = (nanoUsd: number) => Math.ceil(nanoUsd / 1000);

export const inputTotal = (usage: TokenUsage): number =>
  usage.input_tokens +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);

/** 応答の usage から求める実費（micro USD） */
export const costOf = (model: Model, usage: TokenUsage): number => {
  const price = priceOf(model, inputTotal(usage));
  return toMicroUsd(
    usage.input_tokens * price.input +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      usage.output_tokens * price.output,
  );
};

/** cache が効かず、出力を上限まで使った場合の費用。入力の token 数は推定なので 5% を足す */
export const worstCost = (model: Model, inputTokens: number, maxTokens: number): number => {
  const padded = Math.ceil((inputTokens * 105) / 100);
  const price = priceOf(model, padded);
  return toMicroUsd(padded * price.cacheWrite + maxTokens * price.output);
};

/** 前回の入力を cache から読み、残りを書き込む場合の見込み */
export const expectedCost = (
  model: Model,
  inputTokens: number,
  cachedTokens: number,
  outputTokens: number,
): number => {
  const price = priceOf(model, inputTokens);
  const cached = Math.min(cachedTokens, inputTokens);
  return toMicroUsd(
    cached * price.cacheRead +
      (inputTokens - cached) * price.cacheWrite +
      outputTokens * price.output,
  );
};
