export interface User {
  /** 投稿者の判定に使う */
  id: string;
  /** 表示に使う */
  name: string;
  isAdmin: boolean;
}

const ADMIN_GROUP = 'admin';

// token では配列だが、HTTP API が Lambda に渡す形は文書にないため、文字列も読む
const parseGroups = (value: unknown): unknown[] => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  return value.replace(/^\[(.*)\]$/, '$1').split(/[\s,]+/);
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/** access token の claims でなければ undefined を返す。署名などは HTTP API が検証済み。 */
export const parseUser = (claims: unknown): User | undefined => {
  if (typeof claims !== 'object' || claims === null) return undefined;
  const {
    token_use: tokenUse,
    sub,
    username,
    'cognito:groups': groups,
  } = claims as Record<string, unknown>;
  if (tokenUse !== 'access' || !isNonEmptyString(sub) || !isNonEmptyString(username)) {
    return undefined;
  }
  return { id: sub, name: username, isAdmin: parseGroups(groups).includes(ADMIN_GROUP) };
};
