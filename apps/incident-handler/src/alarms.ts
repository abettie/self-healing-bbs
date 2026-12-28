import { DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import type { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import type { AlarmState } from '@self-healing-bbs/incident-store';

export interface Alarm {
  state: AlarmState;
  since: Date;
}

/** 存在しないアラームは、結果に含まれない。 */
export const describeAlarms = async (
  client: CloudWatchClient,
  names: string[],
): Promise<Map<string, Alarm>> => {
  const { MetricAlarms = [] } = await client.send(new DescribeAlarmsCommand({ AlarmNames: names }));
  return new Map(
    MetricAlarms.map((alarm) => [
      alarm.AlarmName!,
      {
        state: alarm.StateValue!,
        since: (alarm.StateTransitionedTimestamp ?? alarm.StateUpdatedTimestamp)!,
      },
    ]),
  );
};
