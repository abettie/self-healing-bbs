import { LookupEventsCommand, type Event } from '@aws-sdk/client-cloudtrail';
import { z } from 'zod';
import { endTime, isoTime, timeRange } from './schema';
import type { InvestigationTargets } from './targets';
import { defineTool, type ToolContext } from './tool';
import { isRecord, parseJson } from './values';

const MAX_PAGES = 10;
// LookupEvents はアカウント全体で毎秒 2 回まで
const INTERVAL_MS = 600;
const DEPLOY_ROLE = 'shbbs-deploy';

const PARAMETER_KEYS = [
  'functionName',
  'qualifier',
  'name',
  'functionVersion',
  'reservedConcurrentExecutions',
  'timeout',
  'memorySize',
  'action',
  'principal',
  'sourceArn',
  'statementId',
  'roleName',
  'policyName',
  'policyArn',
  'policyDocument',
  'permissionsBoundary',
  'apiId',
  'routeId',
  'routeKey',
  'target',
  'authorizationType',
  'authorizerId',
  'integrationId',
  'integrationUri',
  'integrationType',
  'stageName',
  'id',
  'type',
  'overwrite',
];

const eventSource = (value: string) => [
  { AttributeKey: 'EventSource' as const, AttributeValue: value },
];

const AREAS = {
  lambda: {
    region: 'tokyo',
    lookups: eventSource('lambda.amazonaws.com'),
    identifiers: (t: InvestigationTargets) => Object.values(t.functions),
  },
  iam: {
    region: 'usEast1',
    lookups: eventSource('iam.amazonaws.com'),
    identifiers: (t: InvestigationTargets) => [t.bbsApiRoleName],
  },
  api_gateway: {
    region: 'tokyo',
    lookups: eventSource('apigateway.amazonaws.com'),
    identifiers: (t: InvestigationTargets) => [t.apiId],
  },
  app_config: {
    region: 'tokyo',
    lookups: ['PutParameter', 'DeleteParameter', 'DeleteParameters'].map((name) => ({
      AttributeKey: 'EventName' as const,
      AttributeValue: name,
    })),
    identifiers: (t: InvestigationTargets) => [t.configPath],
  },
  cloudfront: {
    region: 'usEast1',
    lookups: eventSource('cloudfront.amazonaws.com'),
    identifiers: (t: InvestigationTargets) => [t.distributionId],
  },
} as const;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const actorOf = (identity: Record<string, unknown>) => {
  const context = isRecord(identity.sessionContext) ? identity.sessionContext : {};
  const issuer = isRecord(context.sessionIssuer) ? context.sessionIssuer : {};
  if (issuer.userName === DEPLOY_ROLE) return 'github_actions';
  if (identity.type === 'AWSService' || identity.invokedBy !== undefined) return 'aws_service';
  return 'other';
};

const viaOf = (detail: Record<string, unknown>) => {
  const agent = typeof detail.userAgent === 'string' ? detail.userAgent : '';
  if (agent.includes('Terraform')) return 'terraform';
  if (agent.includes('aws-cli')) return 'cli';
  const fromConsole = String(detail.sessionCredentialFromConsole) === 'true';
  return agent.includes('console.amazonaws.com') || fromConsole ? 'console' : 'other';
};

const parametersOf = (request: unknown) => {
  if (!isRecord(request)) return {};
  return Object.fromEntries(
    PARAMETER_KEYS.filter((key) =>
      ['string', 'number', 'boolean'].includes(typeof request[key]),
    ).map((key) => [key, request[key]]),
  );
};

const toChange = (event: Event, detail: Record<string, unknown>) => ({
  time: event.EventTime?.toISOString(),
  event_name: event.EventName,
  region: typeof detail.awsRegion === 'string' ? detail.awsRegion : undefined,
  error_code: typeof detail.errorCode === 'string' ? detail.errorCode : undefined,
  actor: actorOf(isRecord(detail.userIdentity) ? detail.userIdentity : {}),
  via: viaOf(detail),
  parameters: parametersOf(detail.requestParameters),
});

// 件数の上限で打ち切ったときに、どこまで調べたかを伝える
const truncationNote = (events: Event[], singleLookup: boolean) => {
  const times = events.flatMap((event) => (event.EventTime ? [event.EventTime.getTime()] : []));
  // lookup が複数のときは、lookup ごとに調べ終えた時刻が違う
  return singleLookup && times.length > 0
    ? `件数の上限に達したため、${new Date(Math.min(...times)).toISOString()} より前の操作は調べていない`
    : '件数の上限に達したため、調べていない操作がある';
};

const createThrottle = () => {
  let tail: Promise<unknown> = Promise.resolve();
  let lastStart = -Infinity;

  return <T>({ now, sleep, signal }: ToolContext, send: () => Promise<T>): Promise<T> => {
    const result = tail.then(async () => {
      signal.throwIfAborted();
      const wait = lastStart + INTERVAL_MS - now();
      if (wait > 0) await sleep(wait);
      signal.throwIfAborted();
      lastStart = now();
      // 中断に応じない呼び出しで、後の呼び出しが止まらないようにする
      const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
      });
      return Promise.race([send(), aborted]);
    });
    tail = result.catch(() => undefined);
    return result;
  };
};

export const createListConfigChanges = () => {
  const throttle = createThrottle();

  return defineTool({
    name: 'list_config_changes',
    description:
      'CloudTrail に残る、掲示板のリソースの設定を変更した操作を新しい順に返します。障害の直前に誰の手段（Terraform、CLI、console、CI）で何が変わったかを調べるときに使います。操作者の名前、IP address、ほかのリソースの操作の中身は返しません。期間は 90 日前まで、幅は 7 日以内で、直近の操作はまだ現れないことがあります。',
    schema: z.strictObject({
      area: z
        .enum(Object.keys(AREAS) as [keyof typeof AREAS, ...(keyof typeof AREAS)[]])
        .describe('対象の種類'),
      start_time: isoTime('期間の始め（ISO 8601 の UTC）'),
      end_time: endTime,
    }),
    timeoutMs: 40_000,
    run: async (input, context) => {
      const { clients, targets, now, signal } = context;
      const { start, end } = timeRange(input, now(), { maxAgeDays: 90, maxHours: 7 * 24 });
      const area = AREAS[input.area];
      const client = clients.cloudtrail[area.region];

      const events: Event[] = [];
      let pages = 0;
      let truncated = false;
      for (const lookup of area.lookups) {
        let token: string | undefined;
        do {
          if (pages >= MAX_PAGES) {
            truncated = true;
            break;
          }
          const page = await throttle(context, () =>
            client.send(
              new LookupEventsCommand({
                LookupAttributes: [lookup],
                StartTime: new Date(start),
                EndTime: new Date(end),
                MaxResults: 50,
                NextToken: token,
              }),
              { abortSignal: signal },
            ),
          );
          events.push(...(page.Events ?? []));
          token = page.NextToken;
          pages += 1;
        } while (token);
      }

      const related = area.identifiers(targets).map((id) => {
        // / で始まる名前は、ARN の中では parameter の直後に続く
        const before = id.startsWith('/') ? '' : '(?<![A-Za-z0-9_-])';
        return new RegExp(`${before}${escapeRegExp(id)}(?![A-Za-z0-9_-])`);
      });
      let unrelated = 0;
      const changes = events
        .filter((event) => event.ReadOnly !== 'true')
        .sort((a, b) => (b.EventTime?.getTime() ?? 0) - (a.EventTime?.getTime() ?? 0))
        .flatMap((event) => {
          const detail = parseJson(event.CloudTrailEvent ?? '');
          const text = isRecord(detail)
            ? JSON.stringify([detail.requestParameters, detail.responseElements])
            : '';
          if (!isRecord(detail) || !related.some((pattern) => pattern.test(text))) {
            unrelated += 1;
            return [];
          }
          return [toChange(event, detail)];
        });

      return {
        data: { unrelated_changes: unrelated },
        items: { key: 'events', values: changes },
        notes: [
          'CloudTrail の記録は平均約 5 分遅れる',
          ...(truncated ? [truncationNote(events, area.lookups.length === 1)] : []),
        ],
        truncated,
      };
    },
  });
};
