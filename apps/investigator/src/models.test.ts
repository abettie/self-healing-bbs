import { describe, expect, test } from 'vitest';
import { costOf, expectedCost, worstCost } from './models';

describe('費用（micro USD）', () => {
  test('入力、cache の書き込みと読み取り、出力を単価で足す', () => {
    expect(
      costOf('claude-opus-5-6', {
        input_tokens: 1000,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 1000,
        output_tokens: 1000,
      }),
    ).toBe(4000 + 5000 + 200 + 20_000);
  });

  test('端数は切り上げる', () => {
    expect(
      costOf('claude-opus-5-6', { input_tokens: 0, cache_read_input_tokens: 15, output_tokens: 0 }),
    ).toBe(3);
    expect(costOf('claude-haiku-5-5', { input_tokens: 1, output_tokens: 0 })).toBe(1);
  });

  test('Haiku は入力の合計が 10 万を超えると高い単価', () => {
    const usage = (input_tokens: number) => ({
      input_tokens,
      cache_read_input_tokens: 50_000,
      output_tokens: 1000,
    });
    expect(costOf('claude-haiku-5-5', usage(50_000))).toBe(5000 + 500 + 500);
    expect(costOf('claude-haiku-5-5', usage(50_001))).toBe(25_001 + 2500 + 2500);
  });

  test('最悪の費用は 5% を足し、足した後の値で単価を決める', () => {
    expect(worstCost('claude-opus-5-6', 10_000, 6000)).toBe(52_500 + 120_000);
    expect(worstCost('claude-haiku-5-5', 96_000, 6000)).toBe(63_000 + 15_000);
  });

  test('見込みは、前回の入力を cache から読む', () => {
    expect(expectedCost('claude-opus-5-6', 12_000, 10_000, 2000)).toBe(2000 + 10_000 + 40_000);
  });
});
