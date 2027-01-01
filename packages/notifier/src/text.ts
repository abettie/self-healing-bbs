const TRUNCATED = '…（続きは管理画面）';

// mrkdwn の装飾、mention、channel の指定、link の記号。全角にすると、読めるまま効果がなくなる
const FULL_WIDTH: Record<string, string> = {
  '&': '＆',
  '<': '＜',
  '>': '＞',
  '*': '＊',
  '~': '～',
  '`': '｀',
  '@': '＠',
  '#': '＃',
};

/** 信頼できない文字列を、Slack の mrkdwn に埋め込めるようにする。長さは code point で数える。 */
export const plainText = (value: string, maxLength: number): string => {
  const text = value
    .replace(/\r\n?/g, '\n')
    // 見えない文字は、下の置き換えをすり抜けたり、表示の順序を変えたりする
    .replace(/(?![\n\t])[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    // Slack は URL らしい文字列を自動で link にする
    .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S+/gi, (url) =>
      url.replaceAll(':', '：').replaceAll('.', '．'),
    )
    .replace(/[&<>*~`@#]/g, (symbol) => FULL_WIDTH[symbol]!)
    // 識別子の中の _ は斜体にならないので、そのまま読めるようにする
    .replace(/(?<![a-z0-9_])_|_(?![a-z0-9_])/gi, '＿');
  if (text === '') return '記載なし';

  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  return `${characters.slice(0, maxLength - Array.from(TRUNCATED).length).join('')}${TRUNCATED}`;
};
