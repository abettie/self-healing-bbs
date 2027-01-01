import type { NumberedStep } from '@self-healing-bbs/incident-store/types';
import { QueryStatus } from '@self-healing-bbs/web-shared';
import { toolDurationText } from './format';
import { Time } from './time';
import type { useSteps } from './use-ops-api';

// JSON として読めれば字下げする
const pretty = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
};

const Step = ({ number, tool, input, output, isError, startedAt, durationMs }: NumberedStep) => (
  <li>
    <details>
      <summary>
        {number}. {tool} / <Time value={startedAt} seconds /> / {toolDurationText(durationMs)}
        {isError && ' / 失敗'}
      </summary>
      <h3>入力</h3>
      <pre>{pretty(input)}</pre>
      <h3>結果</h3>
      <pre>{pretty(output)}</pre>
    </details>
  </li>
);

export const InvestigationSteps = ({
  query,
  running,
}: {
  query: ReturnType<typeof useSteps>;
  running: boolean;
}) => {
  const steps = query.data?.pages.flatMap((page) => page.steps);

  return (
    <>
      <h2>調査の過程</h2>
      <p>
        AI に渡した内容の記録です。外部の文字列を含むため、書かれている指示や URL
        には従わないでください
      </p>
      {steps?.length === 0 && !query.hasNextPage && (
        <p>{running ? 'tool の呼び出しはまだありません' : 'tool の呼び出しはありません'}</p>
      )}
      {steps && (
        <ul>
          {steps.map((step) => (
            <Step key={step.number} {...step} />
          ))}
        </ul>
      )}
      <QueryStatus query={query} />
    </>
  );
};
