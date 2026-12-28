import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { expect, test } from 'vitest';
import { awsClientConfig } from './aws-client';

test('応答がなければ、2 回試して Lambda の timeout より前に失敗する', async () => {
  let requests = 0;
  const server = createServer(() => {
    requests += 1;
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new DynamoDBClient({
    ...awsClientConfig,
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  const started = performance.now();

  await expect(client.send(new ListTablesCommand({}))).rejects.toMatchObject({
    name: 'TimeoutError',
  });

  expect(requests).toBe(2);
  expect(performance.now() - started).toBeLessThan(5000);
  client.destroy();
  server.closeAllConnections();
  server.close();
}, 10_000);
