import { expect, test } from 'vitest';
import { describeInput, describeText } from './describe-input';

test('文字の特徴を出す', () => {
  expect(describeText('あア亜a1 \n\u0000\ud800😀、')).toEqual({
    type: 'string',
    length: 11,
    utf16Length: 12,
    lines: 2,
    characters: [
      'hiragana',
      'katakana',
      'kanji',
      'latin',
      'digit',
      'whitespace',
      'control',
      'lone-surrogate',
      'emoji',
      'other',
    ],
  });
});

test('値と、想定外の形の key を含めない', () => {
  const result = describeInput({
    title: 'secret-value',
    count: -1.5,
    'user@example.com': true,
    list: [1, 2, 3, 4],
    deep: { a: { b: { c: 'secret-value' } } },
  });

  expect(result).toMatchObject({
    type: 'object',
    omittedKeys: 1,
    fields: {
      title: { type: 'string', length: 12 },
      count: { type: 'number', integer: false, negative: true },
      list: { type: 'array', length: 4, items: [{}, {}, {}] },
      deep: { fields: { a: { fields: { b: { type: 'object', omittedKeys: 1 } } } } },
    },
  });
  expect(JSON.stringify(result)).not.toMatch(/secret-value|example/);
});

test('key は 10 個まで出す', () => {
  const input = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i]));

  const result = describeInput(input);

  expect(result).toHaveProperty('omittedKeys', 2);
  expect(Object.keys((result as { fields: object }).fields)).toHaveLength(10);
});
