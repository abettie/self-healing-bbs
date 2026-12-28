const REDACTED = '[REDACTED]';

// 末尾で判定する。inputTokens、maxTokens、tokenUse のような秘密でない項目を残すため。
const SECRET_KEY =
  /(?:password|passwd|secret|token|authorization|cookies?|apikey|credentials?|email|emailaddress)$/;

// 投稿の本文。object は残して中を調べる（describeInput の結果を出すため）。
const CONTENT_KEYS = new Set(['title', 'body']);

// どれも 1 つの位置から戻りながら何度も読み直さない形にする（ReDoS を避ける）。
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,4}/g,
  /(?<![A-Za-z0-9._%+'-])[A-Za-z0-9._%+'-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g,
  /sk-ant-[A-Za-z0-9_-]+/g,
  /xox[a-z]-[A-Za-z0-9-]+/g,
  /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
];

const redactString = (text: string): string =>
  SECRET_PATTERNS.reduce((result, pattern) => result.replace(pattern, REDACTED), text);

/** JSON.stringify の replacer としても使う、1 項目分の除去。 */
export const redactEntry = (key: string, value: unknown): unknown => {
  if (value === null || value === undefined) return value;
  if (SECRET_KEY.test(key.toLowerCase().replace(/[-_]/g, ''))) return REDACTED;
  if (CONTENT_KEYS.has(key) && (typeof value === 'string' || Array.isArray(value))) return REDACTED;
  return typeof value === 'string' ? redactString(value) : value;
};

const walk = (key: string, value: unknown, ancestors: Set<object>): unknown => {
  const replaced = redactEntry(key, value);
  // Error は logger の formatter に任せる
  if (typeof replaced !== 'object' || replaced === null || replaced instanceof Error) {
    return replaced;
  }
  if (ancestors.has(replaced)) return '[Circular]';

  ancestors.add(replaced);
  let result: unknown;
  if ('toJSON' in replaced && typeof replaced.toJSON === 'function') {
    result = walk(key, (replaced.toJSON as () => unknown).call(replaced), ancestors);
  } else if (Array.isArray(replaced)) {
    result = replaced.map((item, index) => walk(String(index), item, ancestors));
  } else {
    result = Object.fromEntries(
      Object.entries(replaced).map(([k, v]) => [k, walk(k, v, ancestors)]),
    );
  }
  ancestors.delete(replaced);
  return result;
};

/** 値の中の秘密情報と本文を [REDACTED] に置き換えた複製を返す。 */
export const redact = (value: unknown): unknown => walk('', value, new Set());
