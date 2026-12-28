import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { expect, test, vi } from 'vitest';
import { describeAlarms } from './alarms';

test('存在するアラームの状態と、その状態になった時刻を返す', async () => {
  const transitioned = new Date('2026-12-28T00:00:00.000Z');
  const updated = new Date('2026-12-28T01:00:00.000Z');
  const send = vi.fn(() =>
    Promise.resolve({
      MetricAlarms: [
        {
          AlarmName: 'a',
          StateValue: 'ALARM',
          StateTransitionedTimestamp: transitioned,
          StateUpdatedTimestamp: updated,
        },
        { AlarmName: 'b', StateValue: 'OK', StateUpdatedTimestamp: updated },
      ],
    }),
  );
  const client = { send } as unknown as CloudWatchClient;

  await expect(describeAlarms(client, ['a', 'b', 'c'])).resolves.toEqual(
    new Map([
      ['a', { state: 'ALARM', since: transitioned }],
      ['b', { state: 'OK', since: updated }],
    ]),
  );
  const command = (send.mock.calls[0] as unknown[])[0] as DescribeAlarmsCommand;
  expect(command).toBeInstanceOf(DescribeAlarmsCommand);
  expect(command.input).toEqual({ AlarmNames: ['a', 'b', 'c'] });
});
