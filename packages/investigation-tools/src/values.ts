export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** 許可した項目だけの複製を作る。object の値は、中身を確かめられないので捨てる。 */
export const pick = (source: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(
    keys
      .filter((key) => {
        const value = source[key];
        if (Array.isArray(value)) return value.every((item) => typeof item === 'string');
        return value !== undefined && (value === null || typeof value !== 'object');
      })
      .map((key) => [key, source[key]]),
  );
