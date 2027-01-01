import { redact } from '@self-healing-bbs/shared';

export const MAX_STRING_LENGTH = 1000;
const MAX_POLICY_DOCUMENT_LENGTH = 2000;

// UUID の末尾や 13 桁の時刻は残し、文末の . は許す
const ACCOUNT_ID = /(?<![A-Za-z0-9_.-])\d{12}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/g;
const IPV4 =
  /(?<!\d\.?)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\.?\d)/g;

const mask = (text: string) => text.replace(ACCOUNT_ID, '[ACCOUNT]').replace(IPV4, '[IP]');

/** 文字（code point）の途中で切らずに、先頭の max 文字にする。 */
export const clip = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const characters = Array.from(text);
  if (characters.length <= max) return text;
  return `${characters.slice(0, max).join('')}…[+${characters.length - max}文字]`;
};

const walk = (value: unknown, max: number): unknown => {
  if (typeof value === 'string') return clip(mask(value), max);
  if (Array.isArray(value)) return value.map((item) => walk(item, max));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      mask(key),
      walk(item, key === 'policyDocument' ? Math.max(max, MAX_POLICY_DOCUMENT_LENGTH) : max),
    ]),
  );
};

/** 秘密情報、アカウント ID、IP address を除き、長い文字列を切る。 */
export const sanitize = (value: unknown, maxStringLength = MAX_STRING_LENGTH): unknown =>
  walk(redact(value), maxStringLength);
