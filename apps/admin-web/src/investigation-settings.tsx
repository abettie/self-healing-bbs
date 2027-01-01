import type { InvestigationControl } from '@self-healing-bbs/incident-store/types';
import {
  ErrorMessage,
  PageHeading,
  QueryStatus,
  useAsyncAction,
} from '@self-healing-bbs/web-shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { usdText } from './format';
import { Time } from './time';
import { useOpsApi } from './use-ops-api';

const QUERY_KEY = ['investigation'];

const confirmMessage = ({ setting, usage }: InvestigationControl) =>
  setting.enabled
    ? `自動調査を無効にしますか？
以後に検知した障害は調査されません。
実行中の調査は止まりません。`
    : `自動調査を有効にしますか？
AI の費用がかかります（1 件で最大 ${usage.perInvestigationUsd} USD、月に ${usage.limitUsd} USD まで）。
すでに作成済みのインシデントは調査されません。`;

const Usage = ({ usage }: InvestigationControl) => (
  <>
    <h2>今月の AI の費用</h2>
    <p>
      {usdText(usage.spentUsd).replace(/ USD/, '')} / {usage.limitUsd} USD
    </p>
    <p>
      対象の月: {usage.month}（UTC）。調査中のものは 1 件 {usage.perInvestigationUsd} USD
      として数えます
    </p>
    {usage.limitReached && (
      <p className="warning">残りが 1 件分に満たないため、月が変わるまで調査は行われません</p>
    )}
  </>
);

export const InvestigationSettings = () => {
  const api = useOpsApi();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => api.getControl(signal),
  });
  const { run, pending, error } = useAsyncAction();
  const [notice, setNotice] = useState('');
  const control = query.data;

  const toggle = (current: InvestigationControl) => {
    if (!window.confirm(confirmMessage(current))) return;
    const { enabled, version } = current.setting;
    setNotice('');
    void run(async () => {
      try {
        await api.setInvestigation(enabled ? { enabled: false } : { enabled: true, version });
        setNotice(enabled ? '自動調査を無効にしました' : '自動調査を有効にしました');
      } finally {
        // 失敗しても変わっていることがあるので、取り直す
        await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      }
    });
  };

  return (
    <>
      <PageHeading title="自動調査" />
      <p>
        有効にすると、以後に検知した障害を AI
        が自動で調査します。すでに作成済みのインシデントは調査されません。無効にしても検知と通知は続きます。実行中の調査は止まりません。
      </p>
      {control && (
        <>
          <h2>現在の状態</h2>
          <dl>
            <dt>自動調査</dt>
            <dd>{control.setting.enabled ? '有効' : '無効'}</dd>
            <dt>最後の変更</dt>
            <dd>
              {control.setting.updatedAt === null ? (
                'まだ変更されていません（初期値は無効）'
              ) : (
                <>
                  <Time value={control.setting.updatedAt} seconds /> /{' '}
                  {control.setting.updatedBy ?? '不明'}
                </>
              )}
            </dd>
          </dl>
          {error !== null && <ErrorMessage error={error} />}
          {notice && <p role="status">{notice}</p>}
          <button
            type="button"
            disabled={pending || query.isFetching}
            onClick={() => toggle(control)}
          >
            {control.setting.enabled ? '自動調査を無効にする' : '自動調査を有効にする'}
          </button>
          <Usage {...control} />
        </>
      )}
      <QueryStatus query={query} />
    </>
  );
};
