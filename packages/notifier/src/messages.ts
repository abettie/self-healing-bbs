import type {
  Incident,
  InvestigationTrigger,
  Task,
  TaskKind,
} from '@self-healing-bbs/incident-store';
import { describeAlarmName } from './alarms';
import { plainText } from './text';

export type NotificationTask = Task & { kind: Exclude<TaskKind, 'INVESTIGATE'> };

export interface ReportInput {
  incidentId: string;
  outcome: 'COMPLETED' | 'PARTIAL';
  trigger: InvestigationTrigger;
  report: { summary: string; impact: string; cause: string; actions: string };
}

export interface Message {
  title: string;
  description: string;
  id?: string;
}

const dateTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const formatTime = (iso: string) => {
  const parts = Object.fromEntries(
    dateTime.formatToParts(new Date(iso)).map(({ type, value }) => [type, value]),
  );
  const { year, month, day, hour, minute, second } = parts;
  return `${year}-${month}-${day} ${hour}:${minute}:${second}（日本時間）`;
};

// 値がない項目は、行ごと省く
const timeLine = (label: string, iso: string | undefined) =>
  iso ? `*${label}*: ${formatTime(iso)}` : undefined;

const lines = (...values: (string | undefined)[]) =>
  values.filter((value) => value !== undefined).join('\n');

const alarmLines = (label: string, alarmNames: string[]) =>
  alarmNames.length
    ? lines(`*${label}*:`, ...alarmNames.map((name) => `• ${describeAlarmName(name)}`))
    : undefined;

const detailLink = (adminUrl: string, incidentId: string) =>
  `<${adminUrl}/incidents/${incidentId}|管理画面で詳細を見る>`;

const INVESTIGATION = {
  REQUESTED: '依頼しました。結果は別の通知でお知らせします',
  DISABLED: '無効になっているため行いません',
  NOT_CONNECTED: '準備ができていないため行いません',
  MONTHLY_LIMIT: '今月の費用の上限に達したため行いません',
};

// 作成と完了が同時に起きると、作成の通知の写しが完了の状態になる
const resolvedNote = ({ status, resolution }: Incident) => {
  if (status !== 'RESOLVED') return undefined;
  if (resolution === 'RECOVERED') {
    return '*補足*: この通知を作った時点で、すでに回復しています';
  }
  return '*補足*: この通知を作った時点で、監視が停止しています（回復は確認できていません）';
};

const incidentContent = ({
  kind,
  incident,
  createdAt,
}: NotificationTask): Pick<Message, 'title' | 'description'> => {
  const { openedAt, alarmNames, resolvedAt, resolution, skipReason } = incident;
  switch (kind) {
    case 'OPENED':
      return {
        title: ':rotating_light: 障害を検知しました',
        description: lines(
          timeLine('発生時刻', openedAt),
          alarmLines('検知した内容', alarmNames),
          `*自動調査*: ${INVESTIGATION[skipReason ?? 'REQUESTED']}`,
          resolvedNote(incident),
        ),
      };
    case 'REOPENED':
      return {
        title: ':rotating_light: 障害が再発しました',
        description: lines(
          timeLine('再発の確認', createdAt),
          timeLine('最初の発生', openedAt),
          alarmLines('これまでに検知した内容', alarmNames),
          '*自動調査*: 短時間の再発のため、新しい調査は行いません',
          resolvedNote(incident),
        ),
      };
    case 'RESOLVED': {
      // 回復を確認できたときだけ、回復と伝える
      const recovered = resolution === 'RECOVERED';
      return {
        title: recovered
          ? ':white_check_mark: 障害から回復しました'
          : ':warning: 監視が停止したため、インシデントを閉じました',
        description: lines(
          recovered
            ? 'すべてのアラームが正常に戻ったことを確認しました。'
            : '回復したかどうかは確認できていません。掲示板の状態を確認してください。',
          timeLine(recovered ? '回復の確認' : '停止の確認', resolvedAt),
          timeLine('発生時刻', openedAt),
          alarmLines('検知していた内容', alarmNames),
        ),
      };
    }
    case 'INVESTIGATION_SKIPPED':
      return {
        title: ':warning: 調査を行いませんでした',
        description: lines(
          timeLine('発生時刻', openedAt),
          skipReason ? `*理由*: ${INVESTIGATION[skipReason]}` : undefined,
          '人が調査してください。',
        ),
      };
    case 'INVESTIGATION_FAILED':
      return {
        title: ':warning: 調査が始まりませんでした',
        description: lines(
          timeLine('発生時刻', openedAt),
          '調査結果は届きません。人が調査してください。',
        ),
      };
  }
};

export const incidentMessage = (task: NotificationTask, adminUrl: string): Message => {
  const { title, description } = incidentContent(task);
  return {
    title,
    description: lines(description, detailLink(adminUrl, task.incident.incidentId)),
    id: task.taskId,
  };
};

export const reportMessage = (
  { incidentId, outcome, trigger, report }: ReportInput,
  adminUrl: string,
): Message => {
  const partial = outcome === 'PARTIAL';
  const heading = trigger === 'MANUAL' ? '疎通確認の結果が出ました' : '調査結果が出ました';
  return {
    title: `:mag: ${heading}${partial ? '（途中まで）' : ''}`,
    description: lines(
      partial
        ? '時間、費用、往復回数のいずれかの上限に達したため、途中までの結果です。'
        : undefined,
      '*概要*',
      plainText(report.summary, 600),
      '',
      '*影響*',
      plainText(report.impact, 400),
      '',
      '*推定原因*',
      plainText(report.cause, 800),
      '',
      '*推奨する対応*',
      plainText(report.actions, 1000),
      '',
      'AI による推定です。一部の記号は全角に置き換えているので、コマンドや根拠は管理画面で確認してください。',
      detailLink(adminUrl, incidentId),
    ),
  };
};
