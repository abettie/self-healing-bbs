import { LambdaClient } from '@aws-sdk/client-lambda';
import type { Task } from '@self-healing-bbs/incident-store';
import { createLogger } from '@self-healing-bbs/shared';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { captureOutput } from '../../../packages/shared/src/test-support';
import { createStartInvestigation } from './investigate';

const ARN = 'arn:aws:lambda:ap-northeast-1:123456789012:function:shbbs-investigator:live';

const task: Task = {
  taskId: 'task-1',
  kind: 'INVESTIGATE',
  incident: {
    incidentId: 'inc-1',
    status: 'OPEN',
    openedAt: '2027-01-01T01:00:00.000Z',
    alarmNames: ['shbbs-bbs-api-5xx'],
  },
  createdAt: '2027-01-01T01:00:00.000Z',
};

let output: ReturnType<typeof captureOutput>;
beforeEach(() => {
  output = captureOutput();
});
afterEach(() => vi.restoreAllMocks());

const setup = (functionArn: string | undefined, statusCode = 202) => {
  const requests: { path: string; headers: Record<string, string>; body: string }[] = [];
  const client = new LambdaClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    maxAttempts: 1,
    requestHandler: {
      handle: (request: { path: string; headers: Record<string, string>; body: Uint8Array }) => {
        requests.push({ ...request, body: Buffer.from(request.body).toString() });
        return Promise.resolve({
          response: { statusCode, headers: {}, body: Buffer.from('') },
        });
      },
    },
  });
  const start = createStartInvestigation({ functionArn, client, logger: createLogger('test') });
  return { start, requests };
};

test.each([undefined, ''])('起動先がなければ（%j）undefined を返す', (arn) => {
  expect(setup(arn).start).toBeUndefined();
});

test('incidentId を非同期で渡して、log を残す', async () => {
  const { start, requests } = setup(ARN);

  await start!(task);

  expect(requests).toHaveLength(1);
  expect(requests[0]!.headers['x-amz-invocation-type']).toBe('Event');
  expect(decodeURIComponent(requests[0]!.path)).toContain(ARN);
  expect(JSON.parse(requests[0]!.body)).toEqual({ action: 'investigate', incidentId: 'inc-1' });
  expect(output.entries()).toEqual([
    expect.objectContaining({ event: 'investigation_requested', incidentId: 'inc-1' }),
  ]);
});

test('202 でなければ失敗にする', async () => {
  const { start } = setup(ARN, 200);
  await expect(start!(task)).rejects.toThrow('investigator was not invoked');
  expect(output.text()).toBe('');
});
