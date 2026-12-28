import { SafeError } from '@self-healing-bbs/shared';
import { describe, expect, test } from 'vitest';
import { parseInput } from './event';

const names = ['alarm-a'];

const stateChange = (value: string, previous?: string, overrides: object = {}) => ({
  'detail-type': 'CloudWatch Alarm State Change',
  source: 'aws.cloudwatch',
  detail: {
    alarmName: 'alarm-a',
    state: { value, timestamp: '2019-10-02T17:04:40.989+0000', reason: 'reason' },
    previousState: previous && { value: previous },
    ...overrides,
  },
});

test('照合の入力', () => {
  expect(parseInput({ action: 'reconcile' }, names)).toEqual({ type: 'reconcile' });
});

test.each([
  ['ALARM', 'OK'],
  ['ALARM', undefined],
  ['OK', 'ALARM'],
])('%s（直前は %s）を使い、時刻を正規化する', (value, previous) => {
  expect(parseInput(stateChange(value, previous), names)).toEqual({
    type: 'alarm',
    event: { alarmName: 'alarm-a', state: value, at: '2019-10-02T17:04:40.989Z' },
  });
});

test.each([
  ['OK', 'INSUFFICIENT_DATA'],
  ['OK', undefined],
  ['INSUFFICIENT_DATA', 'ALARM'],
])('%s（直前は %s）は無視する', (value, previous) => {
  expect(parseInput(stateChange(value, previous), names)).toEqual({
    type: 'ignored',
    alarmName: 'alarm-a',
    state: value,
  });
});

describe('不正な入力', () => {
  test.each([
    undefined,
    'secret-value',
    { action: 'secret-value' },
    stateChange('secret-value'),
    stateChange('ALARM', 'OK', { alarmName: 'secret-value' }),
    stateChange('ALARM', 'OK', { state: { value: 'ALARM', timestamp: 'secret-value' } }),
    stateChange('ALARM', 'OK', {
      state: { value: 'ALARM', timestamp: '2019-13-02T17:04:40.989+0000' },
    }),
  ])('受け取った値を含まない例外にする（%j）', (input) => {
    expect(() => parseInput(input, names)).toThrow(SafeError);
    expect(() => parseInput(input, names)).not.toThrow(/secret-value/);
  });
});
