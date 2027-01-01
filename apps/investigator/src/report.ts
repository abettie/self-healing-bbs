import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type {
  ActionKind,
  Confidence,
  InvestigationLimit,
  InvestigationReport,
  InvestigationStep,
  ReportAction,
} from '@self-healing-bbs/incident-store';
import { redact } from '@self-healing-bbs/shared';
import { z } from 'zod';

export const TOOL_NAMES = [
  'search_logs',
  'get_metrics',
  'get_alarms',
  'get_lambda_config',
  'get_bbs_api_permissions',
  'get_request_path_config',
  'list_config_changes',
  'get_app_config',
  'get_deploy_history',
  'list_source_files',
  'read_source_file',
  'compare_source',
] as const;

// 長さと個数の制限は structured outputs で使えないので、受け取った後に切る
const schema = z.strictObject({
  verdict: z.enum(['cause_identified', 'cause_unknown', 'recovered', 'no_anomaly']),
  confidence: z.enum(['high', 'medium', 'low', 'none']),
  summary: z.string(),
  impact: z.string(),
  cause: z.string(),
  evidence: z.array(z.strictObject({ tool: z.enum(TOOL_NAMES), fact: z.string() })),
  actions: z.array(
    z.strictObject({
      kind: z.enum([
        'rollback',
        'restore_config',
        'remove_reserved_concurrency',
        'apply_terraform',
        'fix_code',
        'check',
      ]),
      target: z.string().nullable(),
      value: z.string().nullable(),
      detail: z.string(),
    }),
  ),
  checked: z.string(),
  unresolved: z.string(),
  suspicious_instructions: z.boolean(),
});

type RawReport = z.infer<typeof schema>;
type RawAction = RawReport['actions'][number];

const format = zodOutputFormat(schema);
/** API に渡す形。parse の関数は渡さず、検証は自分で行う */
export const REPORT_FORMAT = { type: format.type, schema: format.schema };

const MAX_EVIDENCE = 20;
const MAX_ACTIONS = 8;

// 改行と tab 以外の制御文字と、見えない文字。下の除去をすり抜けないように、先に除く
const INVISIBLE = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;
// 「terraform plan」「terraform apply」の語だけは残す。続く ASCII の範囲ごと除く
const COMMAND =
  /(?<![A-Za-z0-9_./-])(?:(?:aws|kubectl|curl|wget|sudo|rm|bash|sh|ssh|docker|npx|eval|chmod)|terraform(?![ \t]+(?:plan|apply)(?![\w-])(?![ \t]*[-<>|&;$=]))|git[ \t]+(?:push|reset|clean|checkout|revert)|npm[ \t]+(?:install|run|exec|publish))[ \t]+[\x21-\x7e](?:[\x20-\x7e\t]*[\x21-\x7e])?/g;
// 日本語の文字の手前までを URL とみなす
const URL_LIKE = /(?:[a-z][a-z0-9+.-]{0,30}:\/\/|www\.|mailto:)[^\s\u3000-\u9fff\uff00-\uffef]*/gi;

const createCleaner = () => {
  let sanitized = false;
  const replace = (text: string, pattern: RegExp, replacement: string) =>
    text.replace(pattern, () => {
      sanitized = true;
      return replacement;
    });

  const clean = (value: string, maxLength: number) => {
    const visible = replace(value.replace(/\r\n?/g, '\n'), INVISIBLE, '');
    const redacted = redact(visible) as string;
    if (redacted !== visible) sanitized = true;
    const text = replace(
      replace(redacted, COMMAND, '［コマンドを除去］'),
      URL_LIKE,
      '［URL を除去］',
    );
    return Array.from(text).slice(0, maxLength).join('');
  };

  return {
    clean,
    mark: () => {
      sanitized = true;
    },
    sanitized: () => sanitized,
  };
};

const FUNCTIONS = ['bbs-api', 'probe'];
const CONFIG_LIMITS: Record<string, number> = {
  'title-max-length': 200,
  'body-max-length': 10_000,
};
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

// tool の結果の形（packages/investigation-tools）。値の照合に使う項目だけを読む
const deployHistorySchema = z.object({
  history: z.array(
    z.object({ version: z.string().optional(), previousVersion: z.string().nullish() }),
  ),
});
const lambdaConfigSchema = z.object({ version: z.string() });
const appConfigSchema = z.object({
  parameters: z.array(
    z.object({
      name: z.string(),
      value: z.string().optional(),
      history: z.array(z.object({ value: z.string().optional() })),
    }),
  ),
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const envelopeSchema = z.object({ untrusted_data: z.unknown() });

/** 成功した tool の結果のうち、形が合うもの。長すぎて省略された結果は含まない */
const results = <T>(steps: InvestigationStep[], tool: string, schema: z.ZodType<T>) =>
  steps
    .filter((step) => step.tool === tool && !step.isError)
    .flatMap(({ input, output }) => {
      const envelope = envelopeSchema.safeParse(parseJson(output));
      const parsed = schema.safeParse(envelope.data?.untrusted_data);
      return parsed.success ? [{ input: parseJson(input), data: parsed.data }] : [];
    });

// 別の関数の version は、戻し先にしない
const versionsOf = (steps: InvestigationStep[], target: string) => {
  const isAbout = (input: unknown, key: 'app' | 'function') =>
    (input as Record<string, unknown> | null | undefined)?.[key] === target;
  return [
    ...results(steps, 'get_deploy_history', deployHistorySchema)
      .filter(({ input }) => isAbout(input, 'app'))
      .flatMap(({ data }) =>
        data.history.flatMap(({ version, previousVersion }) => [version, previousVersion]),
      ),
    ...results(steps, 'get_lambda_config', lambdaConfigSchema)
      .filter(({ input }) => isAbout(input, 'function'))
      .map(({ data }) => data.version),
  ];
};

// 別の項目の値は、戻し先にしない
const configValuesOf = (steps: InvestigationStep[], target: string) =>
  results(steps, 'get_app_config', appConfigSchema).flatMap(({ data }) =>
    data.parameters
      .filter(({ name }) => name === target)
      .flatMap(({ value, history }) => [value, ...history.map((entry) => entry.value)]),
  );

const isVerified = ({ kind, target, value }: RawAction, steps: InvestigationStep[]): boolean => {
  switch (kind) {
    case 'rollback':
      return (
        FUNCTIONS.includes(target ?? '') &&
        POSITIVE_INTEGER.test(value ?? '') &&
        versionsOf(steps, target!).includes(value)
      );
    case 'restore_config': {
      const max = Object.hasOwn(CONFIG_LIMITS, target ?? '') ? CONFIG_LIMITS[target!]! : 0;
      return (
        POSITIVE_INTEGER.test(value ?? '') &&
        Number(value) <= max &&
        configValuesOf(steps, target!).includes(value!)
      );
    }
    case 'remove_reserved_concurrency':
      return FUNCTIONS.includes(target ?? '');
    default:
      return true;
  }
};

const UNVERIFIED_NOTE =
  '（戻し先の値を調査の記録で確かめられなかったため、手順は付けていません。手順書で確かめてください。）';

// 値は検証済みのものだけが渡る
const instructions = (
  kind: ActionKind,
  target: string | null,
  value: string | null,
): Pick<ReportAction, 'procedure' | 'command'> => {
  switch (kind) {
    case 'rollback':
      return {
        procedure: [
          `GitHub の Rollback workflow で、app に ${target}、version に ${value} を指定して実行します（docs/runbook/deploy.md の 2 章）。`,
          '掲示板の動作を確かめます。',
          '原因を修正した後は、docs/runbook/deploy.md の 3 章の手順で戻します。',
        ],
        command: null,
      };
    case 'restore_config':
      return {
        procedure: [
          '下のコマンドで、アプリ設定を戻します。',
          '反映には最長 60 秒かかります。反映の後に、掲示板の動作を確かめます。',
        ],
        command: `aws ssm put-parameter --region ap-northeast-1 --name /self-healing-bbs/config/bbs/${target} --value ${value} --overwrite`,
      };
    case 'remove_reserved_concurrency':
      return {
        procedure: ['下のコマンドで、同時実行数の予約を消します。', '掲示板の動作を確かめます。'],
        command: `aws lambda delete-function-concurrency --region ap-northeast-1 --function-name shbbs-${target}`,
      };
    case 'apply_terraform':
      return {
        procedure: [
          '下のコマンドで差分を確かめ、戻したい差分だけであることを確かめます。',
          'terraform -chdir=infra apply tfplan を実行します。',
          '最後に tfplan を削除します。',
        ],
        command: 'terraform -chdir=infra plan -out=tfplan',
      };
    case 'fix_code':
      return {
        procedure: [
          'コードの修正を master にマージします。自動でデプロイされます。',
          'rollback した後の場合は、docs/runbook/deploy.md の 3 章の手順で戻します。',
        ],
        command: null,
      };
    case 'check':
      return { procedure: [], command: null };
  }
};

const USES_TARGET: ActionKind[] = ['rollback', 'restore_config', 'remove_reserved_concurrency'];
const USES_VALUE: ActionKind[] = ['rollback', 'restore_config'];

/** 形が合わなければ undefined */
export const validateReport = (
  raw: unknown,
  steps: InvestigationStep[],
): InvestigationReport | undefined => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return undefined;
  const report = parsed.data;
  const { clean, mark, sanitized } = createCleaner();

  const executed = new Set(steps.filter(({ isError }) => !isError).map(({ tool }) => tool));
  const evidence = report.evidence.filter(({ tool }) => executed.has(tool));
  if (evidence.length < report.evidence.length) mark();

  const resolved = report.verdict === 'recovered' || report.verdict === 'no_anomaly';
  const actions = (resolved ? [] : report.actions.slice(0, MAX_ACTIONS)).map(
    (action): ReportAction => {
      const detail = clean(action.detail, 1000);
      if (!isVerified(action, steps)) {
        return {
          kind: 'check',
          target: null,
          value: null,
          detail: `${detail}${UNVERIFIED_NOTE}`,
          ...instructions('check', null, null),
        };
      }
      // 使わない項目は検証していないので、残さない
      const { kind } = action;
      const target = USES_TARGET.includes(kind) ? action.target : null;
      const value = USES_VALUE.includes(kind) ? action.value : null;
      return { kind, target, value, detail, ...instructions(kind, target, value) };
    },
  );

  const result = {
    verdict: report.verdict,
    confidence: report.confidence,
    summary: clean(report.summary, 1000),
    impact: clean(report.impact, 1000),
    cause: clean(report.cause, 2000),
    evidence: evidence
      .slice(0, MAX_EVIDENCE)
      .map(({ tool, fact }) => ({ tool, fact: clean(fact, 1000) })),
    actions,
    checked: clean(report.checked, 2000),
    unresolved: clean(report.unresolved, 2000),
    suspicious_instructions: report.suspicious_instructions,
  };
  return { ...result, sanitized: sanitized() };
};

const LIMIT_NAMES: Record<InvestigationLimit, string> = {
  TIME: '時間',
  COST: '費用',
  TURNS: '往復回数',
};

/** AI が報告を書けなかったときに、プログラムが作る */
export const fallbackReport = (
  steps: InvestigationStep[],
  limit: InvestigationLimit,
): InvestigationReport => {
  const counts = new Map<string, number>();
  for (const { tool } of steps) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  // tool の名前は AI が作った文字列なので、知っている名前だけを書く
  const executed = [...counts]
    .filter(([tool]) => (TOOL_NAMES as readonly string[]).includes(tool))
    .map(([tool, count]) => `${tool} ${count} 回`);

  return {
    verdict: 'cause_unknown',
    confidence: 'none',
    summary: `調査が${LIMIT_NAMES[limit]}の上限に達し、AI の報告を作れませんでした。`,
    impact: '確認できていません。',
    cause: '特定できていません。',
    evidence: [],
    actions: [
      {
        kind: 'check',
        target: null,
        value: null,
        detail: '管理画面の調査の記録を確かめ、人が調査してください。',
        ...instructions('check', null, null),
      },
    ],
    checked: executed.length
      ? `実行した tool: ${executed.join('、')}`
      : '実行した tool はありません。',
    unresolved: '原因と影響。',
    suspicious_instructions: false,
    sanitized: false,
  };
};

const CONFIDENCE_NAMES: Record<Exclude<Confidence, 'none'>, string> = {
  high: '高',
  medium: '中',
  low: '低',
};

const ACTION_NAMES: Record<ActionKind, string> = {
  rollback: 'ロールバック',
  restore_config: 'アプリ設定の復元',
  remove_reserved_concurrency: '同時実行数の予約の削除',
  apply_terraform: 'Terraform の適用',
  fix_code: 'コードの修正',
  check: '追加の確認',
};

const actionLine = ({ kind, target, value, detail }: ReportAction, index: number) => {
  const targets = [target && `対象: ${target}`, value && `値: ${value}`].filter(Boolean);
  // 長いと後ろが切れるので、対象と値を理由より前に書く
  const suffix = targets.length ? `（${targets.join('、')}）` : '';
  return `${index + 1}. ${ACTION_NAMES[kind]}${suffix}: ${detail}`;
};

export const slackReport = (report: InvestigationReport) => {
  const { verdict, confidence, actions } = report;
  const warning = report.suspicious_instructions
    ? '調査したデータに、AI への指示とみられる文字列がありました。内容を慎重に確認してください。\n'
    : '';
  const cause = [
    confidence === 'none' ? undefined : `確度: ${CONFIDENCE_NAMES[confidence]}`,
    ...(verdict === 'cause_unknown'
      ? ['原因を特定できませんでした。', report.cause, `調べた範囲: ${report.checked}`]
      : [report.cause]),
  ];
  const noAction =
    verdict === 'recovered' || verdict === 'no_anomaly'
      ? '対応は不要です'
      : '管理画面の記録を確認し、人が調査してください';

  return {
    summary: `${warning}${report.summary}`,
    impact: report.impact,
    cause: cause.filter((line) => line !== undefined).join('\n'),
    actions: actions.length ? actions.map(actionLine).join('\n') : noAction,
  };
};
