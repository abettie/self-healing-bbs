// 開発基盤の動作確認用。T04 で実際の処理を足すときに消す。
import { expect, test } from 'vitest';
import { greet } from './sample';

test('greet', () => {
  expect(greet('bbs')).toBe('hello, bbs');
});
