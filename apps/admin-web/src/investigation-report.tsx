import type { IncidentDetail, InvestigationReport } from '@self-healing-bbs/incident-store/types';
import { actionLabel, confidenceLabel, verdictLabel } from './labels';

const Text = ({ value }: { value: string }) => <p className="text">{value || '記載なし'}</p>;

const NO_REPORT: Record<string, string> = {
  PENDING: '調査の開始を待っているため、結果はまだありません',
  RUNNING: '調査中のため、結果はまだありません',
  SKIPPED: '調査を行っていないため、結果はありません',
  FAILED: '調査が失敗したため、結果はありません',
  COMPLETED: '調査結果の記録が見つかりません',
  PARTIAL: '調査結果の記録が見つかりません',
};

const Actions = ({ actions, verdict }: InvestigationReport) => {
  if (actions.length === 0) {
    const unnecessary = verdict === 'recovered' || verdict === 'no_anomaly';
    return <p>{unnecessary ? '対応は不要です' : '提案はありません'}</p>;
  }
  return (
    <ol>
      {actions.map(({ kind, target, value, detail, procedure, command }, index) => (
        <li key={index}>
          <dl>
            <dt>種類</dt>
            <dd>{actionLabel(kind)}</dd>
            {target !== null && (
              <>
                <dt>対象</dt>
                <dd>{target || '記載なし'}</dd>
              </>
            )}
            {value !== null && (
              <>
                <dt>値</dt>
                <dd>{value || '記載なし'}</dd>
              </>
            )}
            <dt>理由</dt>
            <dd className="text">{detail || '記載なし'}</dd>
          </dl>
          {procedure.length > 0 && (
            <ol className="procedure">
              {procedure.map((step, number) => (
                <li key={number}>{step}</li>
              ))}
            </ol>
          )}
          {command !== null && <pre>{command}</pre>}
        </li>
      ))}
    </ol>
  );
};

const Report = ({ report }: { report: InvestigationReport }) => (
  <>
    <p>AI による推定です。根拠を確かめてから対応してください</p>
    {report.suspicious_instructions && (
      <p className="warning">
        <strong>警告: </strong>
        調査した log などに、AI
        への指示とみられる文字列がありました。調査結果が誘導されている可能性があるため、根拠を特に注意して確かめてください
      </p>
    )}
    {report.sanitized && <p>秘密情報、URL、コマンドとみられる文字列を取り除いています</p>}
    <dl>
      <dt>結論</dt>
      <dd>{verdictLabel(report.verdict)}</dd>
      <dt>推定原因の確度</dt>
      <dd>{confidenceLabel(report.confidence)}</dd>
    </dl>
    <h3>概要</h3>
    <Text value={report.summary} />
    <h3>影響</h3>
    <Text value={report.impact} />
    <h3>推定原因</h3>
    <Text value={report.cause} />
    <h3>根拠</h3>
    {report.evidence.length === 0 && <p>記載なし</p>}
    <ul>
      {report.evidence.map(({ tool, fact }, index) => (
        <li key={index}>
          <div className="meta">{tool}</div>
          <Text value={fact} />
        </li>
      ))}
    </ul>
    <h3>推奨する対応</h3>
    <Actions {...report} />
    <h3>調べた範囲</h3>
    <Text value={report.checked} />
    <h3>分からなかったこと</h3>
    <Text value={report.unresolved} />
  </>
);

export const InvestigationReportSection = ({ incident, report }: IncidentDetail) => (
  <>
    <h2>調査結果</h2>
    {report ? (
      <Report report={report} />
    ) : (
      <p>{NO_REPORT[incident.investigation] ?? '調査結果はありません'}</p>
    )}
  </>
);
