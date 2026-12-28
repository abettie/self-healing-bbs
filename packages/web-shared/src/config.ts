export interface AppConfig {
  userPoolId: string;
  userPoolClientId: string;
}

export const loadConfig = async (): Promise<AppConfig> => {
  // デプロイで値が変わるので、毎回 server に確かめる
  const response = await fetch('/config.json', {
    cache: 'no-cache',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error('config.json を取得できません');
  const config = (await response.json()) as Partial<Record<keyof AppConfig, unknown>> | null;
  const userPoolId = config?.userPoolId;
  const userPoolClientId = config?.userPoolClientId;
  if (
    typeof userPoolId !== 'string' ||
    !/^[\w-]+_[0-9A-Za-z]+$/.test(userPoolId) ||
    typeof userPoolClientId !== 'string' ||
    userPoolClientId === ''
  ) {
    throw new Error('config.json の内容が不正です');
  }
  return { userPoolId, userPoolClientId };
};
