import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const terraform = readFileSync(new URL('./sites.tf', import.meta.url), 'utf8');
const routesOf = (site: string) => {
  const block = terraform.slice(terraform.indexOf(`module "${site}"`));
  return /api_routes\s*=\s*\[(.*)\]/.exec(block)![1];
};

test('管理画面は、管理 API の経路を先に評価する', () => {
  expect(routesOf('admin_site')).toBe('local.ops_api_route, local.bbs_api_route');
  expect(terraform).toMatch(/path_pattern = "\/api\/ops\/\*"/);
});

test('掲示板には、管理 API の経路がない', () => {
  expect(routesOf('bbs_site')).toBe('local.bbs_api_route');
});
