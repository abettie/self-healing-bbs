const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });

export const DateTime = ({ value }: { value: string }) => (
  <time dateTime={value}>{dateFormat.format(new Date(value))}</time>
);

/** ページをまたいで重複した投稿を除く。 */
export const uniqueById = <T extends { id: string }>(items: T[]): T[] => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];
