import type { Reply, Thread } from '@self-healing-bbs/web-shared';

const EXCERPT_LENGTH = 50;

// 絵文字などを途中で切らないように、code point で数える
const excerpt = (text: string) => {
  const characters = Array.from(text);
  if (characters.length <= EXCERPT_LENGTH) return text;
  return `${characters.slice(0, EXCERPT_LENGTH).join('')}…`;
};

export const threadConfirmMessage = ({ title, authorName }: Thread) =>
  `次のスレッドを削除しますか？この操作は取り消せません。
すべての返信も一緒に削除されます。

題名: ${title}
投稿者: ${authorName}`;

export const replyConfirmMessage = ({ authorName, body }: Reply) =>
  `次の返信を削除しますか？この操作は取り消せません。

投稿者: ${authorName}
本文: ${excerpt(body)}`;
