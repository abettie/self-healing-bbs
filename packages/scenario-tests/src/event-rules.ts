// EventBridge の pattern と input transformer のうち、使っている形だけを扱う
export type Matcher =
  string | { wildcard: string } | { 'anything-but': string } | { exists: false };

export interface Pattern {
  [key: string]: Matcher[] | Pattern;
}

export interface Notification {
  version: string;
  source: string;
  id?: string;
  content: { textType: string; title: string; description: string };
  metadata: { enableCustomActions: boolean };
}

export interface Rule {
  description: string;
  pattern: Pattern;
  input_paths: Record<string, string>;
  template: Notification;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchesValue = (matcher: Matcher, value: unknown) => {
  if (typeof matcher === 'string') return value === matcher;
  if ('exists' in matcher) return value === undefined;
  if (typeof value !== 'string') return false;
  if ('anything-but' in matcher) return value !== matcher['anything-but'];
  return new RegExp(`^${matcher.wildcard.split('*').map(escapeRegExp).join('.*')}$`).test(value);
};

export const matchesPattern = (pattern: Pattern, event: unknown): boolean =>
  Object.entries(pattern).every(([key, expected]) => {
    const value = (event as Record<string, unknown> | undefined)?.[key];
    return Array.isArray(expected)
      ? expected.some((matcher) => matchesValue(matcher, value))
      : matchesPattern(expected, value);
  });

const valueAt = (event: object, path: string) =>
  path
    .slice('$.'.length)
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], event) as string;

export const transform = ({ input_paths, template }: Rule, event: object) =>
  JSON.stringify(template).replace(/<([^<>]+)>/g, (_, name: string) =>
    JSON.stringify(valueAt(event, input_paths[name]!)).slice(1, -1),
  );
