// 金額は整数の micro USD（100 万分の 1 USD）で持つ
export const MONTHLY_BUDGET_MICRO_USD = 5_000_000;
/** 1 件の調査の上限。開始時にこの額を月の費用に予約する */
export const INVESTIGATION_BUDGET_MICRO_USD = 1_000_000;

/** Claude Console の上限に合わせて、UTC の月で区切る */
export const usageMonth = (now: Date): string => now.toISOString().slice(0, 7);

export const isMonthlyLimitReached = (spentMicroUsd: number): boolean =>
  spentMicroUsd + INVESTIGATION_BUDGET_MICRO_USD > MONTHLY_BUDGET_MICRO_USD;
