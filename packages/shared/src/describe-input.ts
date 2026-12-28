export interface TextDescription {
  type: 'string';
  length: number;
  utf16Length: number;
  lines: number;
  characters: string[];
}

export type InputDescription =
  | TextDescription
  | { type: 'null' | 'undefined' | 'boolean' | 'bigint' | 'symbol' | 'function' }
  | { type: 'number'; integer: boolean; negative: boolean }
  | { type: 'array'; length: number; items?: InputDescription[] }
  | { type: 'object'; fields?: Record<string, InputDescription>; omittedKeys?: number };

// 上から順に、1 文字につき最初に当てはまる 1 種類とする
const CHARACTER_KINDS: [string, RegExp][] = [
  ['hiragana', /\p{Script=Hiragana}/u],
  ['katakana', /[\p{Script=Katakana}ーｰ]/u],
  ['kanji', /\p{Script=Han}/u],
  ['latin', /\p{Script=Latin}/u],
  ['digit', /\p{Nd}/u],
  ['whitespace', /\s/u],
  ['control', /\p{Cc}/u],
  ['lone-surrogate', /\p{Cs}/u],
  ['emoji', /[\p{Emoji_Presentation}\p{Extended_Pictographic}\p{Regional_Indicator}]/u],
];

const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const MAX_KEYS = 10;
const MAX_ITEMS = 3;
const MAX_DEPTH = 3;

export const describeText = (text: string): TextDescription => {
  const characters = new Set<string>();
  let length = 0;
  for (const char of text) {
    length += 1;
    characters.add(CHARACTER_KINDS.find(([, pattern]) => pattern.test(char))?.[0] ?? 'other');
  }
  return {
    type: 'string',
    length,
    utf16Length: text.length,
    lines: text.split(/\r\n|\r|\n/).length,
    characters: [...characters],
  };
};

const describe = (value: unknown, depth: number): InputDescription => {
  if (value === null) return { type: 'null' };
  if (typeof value === 'string') return describeText(value);
  if (typeof value === 'number') {
    return { type: 'number', integer: Number.isInteger(value), negative: value < 0 };
  }
  if (typeof value !== 'object') {
    // string、number、object は上と下で扱う
    return { type: typeof value as 'undefined' | 'boolean' | 'bigint' | 'symbol' | 'function' };
  }

  const deeper = depth < MAX_DEPTH;
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      items: deeper
        ? value.slice(0, MAX_ITEMS).map((item) => describe(item, depth + 1))
        : undefined,
    };
  }

  const entries = Object.entries(value);
  const shown = deeper ? entries.filter(([key]) => SAFE_KEY.test(key)).slice(0, MAX_KEYS) : [];
  return {
    type: 'object',
    fields: deeper
      ? Object.fromEntries(shown.map(([key, item]) => [key, describe(item, depth + 1)]))
      : undefined,
    omittedKeys: entries.length - shown.length || undefined,
  };
};

/** 値そのものを含めずに、型と特徴だけを返す。 */
export const describeInput = (value: unknown): InputDescription => describe(value, 0);
