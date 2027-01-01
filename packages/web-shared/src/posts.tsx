import { ApiError } from './errors';

const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });

const secondsFormat = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium',
  timeStyle: 'medium',
});

export const DateTime = ({ value, seconds = false }: { value: string; seconds?: boolean }) => (
  <time dateTime={value}>{(seconds ? secondsFormat : dateFormat).format(new Date(value))}</time>
);

/** ページをまたいで重複した投稿を除く。 */
export const uniqueById = <T extends { id: string }>(items: T[]): T[] => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];

// 404 は既に消えているので、成功と同じに扱う
export const ignoreNotFound = (error: unknown) => {
  if (!(error instanceof ApiError && error.status === 404)) throw error;
};
