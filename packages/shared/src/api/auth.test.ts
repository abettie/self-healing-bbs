import { expect, test } from 'vitest';
import { parseUser } from './auth';

const claims = { token_use: 'access', sub: 'id-1', username: 'taro' };

test.each([
  [undefined, false],
  [['admin'], true],
  [['user', 'admin'], true],
  ['[admin user]', true],
  ['[admin]', true],
  ['admin,user', true],
  ['admin', true],
  [['administrators'], false],
  ['[administrators user]', false],
  ['Admin', false],
])('cognito:groups が %j のとき isAdmin は %s', (groups, isAdmin) => {
  expect(parseUser({ ...claims, 'cognito:groups': groups })).toEqual({
    id: 'id-1',
    name: 'taro',
    isAdmin,
  });
});

test.each([
  undefined,
  { ...claims, token_use: 'id' },
  { ...claims, sub: '' },
  { ...claims, username: undefined },
])('claims が %j なら利用者としない', (value) => {
  expect(parseUser(value)).toBeUndefined();
});
