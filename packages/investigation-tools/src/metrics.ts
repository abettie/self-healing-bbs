import { DescribeAlarmsCommand, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { z } from 'zod';
import { endTime, isoTime, timeRange } from './schema';
import type { InvestigationTargets } from './targets';
import { defineTool } from './tool';

const MAX_POINTS = 60;
// 全系列の点の合計。系列が多くても結果の長さに収め、後ろの系列が丸ごと消えないようにする
const MAX_TOTAL_POINTS = 200;

type Source = 'api' | 'bbs-api' | 'probe' | 'custom';

const SERIES = {
  api_requests: ['api', 'Count', 'Sum'],
  api_4xx: ['api', '4xx', 'Sum'],
  api_5xx: ['api', '5xx', 'Sum'],
  api_latency: ['api', 'Latency', 'Maximum'],
  bbs_api_invocations: ['bbs-api', 'Invocations', 'Sum'],
  bbs_api_errors: ['bbs-api', 'Errors', 'Sum'],
  bbs_api_throttles: ['bbs-api', 'Throttles', 'Sum'],
  bbs_api_duration: ['bbs-api', 'Duration', 'Maximum'],
  bbs_api_concurrency: ['bbs-api', 'ConcurrentExecutions', 'Maximum'],
  dynamodb_errors: ['custom', 'DynamoDbErrors', 'Sum'],
  probe_invocations: ['probe', 'Invocations', 'Sum'],
  probe_errors: ['probe', 'Errors', 'Sum'],
} as const satisfies Record<string, readonly [Source, string, 'Sum' | 'Maximum']>;

type SeriesName = keyof typeof SERIES;

const location = (source: Source, targets: InvestigationTargets) => {
  if (source === 'custom') return { Namespace: 'SelfHealingBbs' };
  if (source === 'api') {
    return {
      Namespace: 'AWS/ApiGateway',
      Dimensions: [{ Name: 'ApiId', Value: targets.apiId }],
    };
  }
  return {
    Namespace: 'AWS/Lambda',
    Dimensions: [{ Name: 'FunctionName', Value: targets.functions[source] }],
  };
};

const periodFor = (widthMs: number) => {
  if (widthMs <= 3_600_000) return 60;
  return widthMs <= 6 * 3_600_000 ? 300 : 1800;
};

const shortTime = (date: Date) => date.toISOString().replace('.000Z', 'Z');

export const getMetrics = defineTool({
  name: 'get_metrics',
  description:
    '掲示板の CloudWatch metric を、期間ごとの値のうち 0 でないもの、合計、最大にして返します。エラーや throttle がいつから増えたか、要求が届いているかを調べるときに使います。一覧にない metric や dimension は指定できません。期間は 14 日前まで、幅は 24 時間以内で、集計の間隔は幅に応じて 1 分、5 分、30 分です。',
  schema: z.strictObject({
    metrics: z
      .array(z.enum(Object.keys(SERIES) as [SeriesName, ...SeriesName[]]))
      .min(1)
      .max(6)
      .describe('系列の名前（1〜6 個）'),
    start_time: isoTime('期間の始め（ISO 8601 の UTC）'),
    end_time: endTime,
  }),
  run: async (input, { clients, targets, now, signal }) => {
    const { start, end } = timeRange(input, now(), { maxAgeDays: 14, maxHours: 24 });
    const period = periodFor(end - start);
    let omitted = 0;
    const names = [...new Set(input.metrics)];
    const maxPoints = Math.min(MAX_POINTS, Math.floor(MAX_TOTAL_POINTS / names.length));

    const series = await Promise.all(
      names.map(async (name) => {
        const [source, metricName, statistic] = SERIES[name];
        const { Datapoints = [] } = await clients.cloudwatch.send(
          new GetMetricStatisticsCommand({
            ...location(source, targets),
            MetricName: metricName,
            StartTime: new Date(start),
            EndTime: new Date(end),
            Period: period,
            Statistics: [statistic],
          }),
          { abortSignal: signal },
        );
        const points = Datapoints.map((point) => ({
          time: point.Timestamp!,
          value: point[statistic] ?? 0,
        })).sort((a, b) => a.time.getTime() - b.time.getTime());
        const nonZero = points.filter(({ value }) => value !== 0);
        omitted += Math.max(0, nonZero.length - maxPoints);

        return {
          name,
          statistic,
          period_seconds: period,
          datapoints: points.length,
          total: statistic === 'Sum' ? points.reduce((sum, p) => sum + p.value, 0) : undefined,
          max: points.length > 0 ? Math.max(...points.map(({ value }) => value)) : undefined,
          non_zero: nonZero.slice(0, maxPoints).map(({ time, value }) => [shortTime(time), value]),
        };
      }),
    );

    return {
      data: {},
      items: { key: 'series', values: series },
      notes: series.some(({ datapoints }) => datapoints === 0)
        ? ['datapoints が 0 の系列は、起動や要求が無かった可能性がある']
        : [],
      omittedItems: omitted,
    };
  },
});

export const getAlarms = defineTool({
  name: 'get_alarms',
  description:
    '掲示板の障害を検知するアラーム 5 個の現在の状態と、状態が変わった時刻、しきい値、対象の metric を返します。調査の始めに、何が異常で、いつから異常かを確かめるときに使います。状態の変化の履歴と、掲示板以外のアラームは返しません。入力はありません。',
  schema: z.strictObject({}),
  run: async (_input, { clients, targets, signal }) => {
    const { MetricAlarms = [] } = await clients.cloudwatch.send(
      new DescribeAlarmsCommand({ AlarmNames: targets.alarmNames }),
      { abortSignal: signal },
    );
    const alarms = MetricAlarms.map((alarm) => ({
      name: alarm.AlarmName,
      state: alarm.StateValue,
      since: alarm.StateTransitionedTimestamp?.toISOString(),
      description: alarm.AlarmDescription,
      threshold: alarm.Threshold,
      metric: `${alarm.Namespace}/${alarm.MetricName}`,
    }));
    const found = new Set(alarms.map(({ name }) => name));
    const missing = targets.alarmNames.filter((name) => !found.has(name));

    return {
      data: { alarms, missing },
      notes: missing.length > 0 ? ['監視を無効にしていると、アラームは存在しない'] : [],
    };
  },
});
