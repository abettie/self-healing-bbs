import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { AT, detail, ID, incident, report, step, useDetail } from './incidents-support';
import {
  apiFailure,
  button,
  expectNoViolations,
  heading,
  login,
  newPasswordRequired,
  open,
  openAdmin,
  PASSWORD,
  server,
  session,
  setPassword,
  useThreads,
} from './support';

const DETAIL = `/incidents/${ID}`;
const UNAVAILABLE = '管理 API を利用できません';
const main = () => screen.getByRole('main').textContent;
const useList = (incidents: object[], nextCursor: string | null = null) =>
  server.use(http.get('*/api/ops/incidents', () => HttpResponse.json({ incidents, nextCursor })));

describe('一覧', () => {
  test('障害と手動の確認を、状態、調査、時間、費用と一緒に出す', async () => {
    useList([
      incident(),
      incident({
        incidentId: '019b6400-0000-7000-8000-0000000000a2',
        trigger: 'MANUAL',
        alarmNames: [],
        resolution: undefined,
        resolvedAt: AT,
      }),
    ]);

    openAdmin('/incidents');

    const [alarm, manual] = await screen.findAllByRole('listitem');
    expect(alarm!.textContent).toMatch(/の障害.*状態: 回復/);
    expect(alarm!.textContent).toContain('検知した内容: 外形監視が失敗した、または動いていない');
    expect(alarm!.textContent).toContain('調査: 完了');
    expect(alarm!.textContent).toContain('継続時間: 1 時間 2 分 3 秒');
    expect(alarm!.textContent).toContain('調査の費用: 0.4123 USD');
    expect(manual!.textContent).toContain('の手動の確認');
    expect(manual!.textContent).toContain('手動の確認（障害ではない）');
    expect(manual!.textContent).not.toContain('検知した内容');
    expect(manual!.textContent).not.toContain('継続時間');
    await expectNoViolations();
  });

  test.each([
    [{ status: 'OPEN' as const, resolvedAt: undefined }, ['状態: 発生中', '継続時間: 継続中']],
    [{ resolution: 'MONITORING_STOPPED' as const }, ['監視の停止により終了（回復は未確認）']],
    [{ resolution: undefined }, ['状態: 終了']],
    [{ resolvedAt: 'broken' }, ['継続時間: 不明']],
    [{ resolvedAt: '2026-12-27T00:00:00.000Z' }, ['継続時間: 不明']],
    [{ investigation: 'PENDING' as const }, ['調査: 開始待ち']],
    [{ investigation: 'SKIPPED' as const }, ['調査: 行っていない']],
    [{ investigation: 'PARTIAL' as const }, ['調査: 途中まで（上限に到達）']],
    [{ alarmNames: ['constructor'] }, ['検知した内容: constructor']],
    [{ costUsd: 0 }, ['調査の費用: 0 USD']],
    [{ costUsd: 0.00001 }, ['調査の費用: 0.0001 USD 未満']],
    [{ costUsd: undefined, investigationStartedAt: undefined }, ['なし（調査を始めていない）']],
    [{ costUsd: undefined, investigation: 'RUNNING' as const }, ['調査の終了後に確定']],
    [{ costUsd: undefined, investigation: 'FAILED' as const }, ['不明（途中で止まったため。']],
  ])('%j の表示', async (extra, texts) => {
    useList([incident(extra)]);

    openAdmin('/incidents');

    const item = await screen.findByRole('listitem');
    for (const text of texts) expect(item.textContent).toContain(text);
  });

  test('0 件', async () => {
    useList([]);

    openAdmin('/incidents');

    await screen.findByText('インシデントはまだありません');
  });

  test('続きを読み込み、最新の状態に更新できる', async () => {
    const cursors: (string | null)[] = [];
    const second = incident({ incidentId: '019b6400-0000-7000-8000-0000000000a2' });
    server.use(
      http.get('*/api/ops/incidents', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        cursors.push(cursor);
        return HttpResponse.json(
          cursor
            ? { incidents: [incident(), second], nextCursor: null }
            : { incidents: [incident()], nextCursor: 'next' },
        );
      }),
    );
    const { user } = openAdmin('/incidents');
    await screen.findByRole('listitem');

    await user.click(button('続きを読み込む'));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    cursors.length = 0;
    await user.click(button('最新の状態に更新'));

    await waitFor(() => expect(cursors).toEqual([null, 'next']));
  });
});

describe('詳細', () => {
  test('概要、履歴、調査、結果、過程を出す', async () => {
    useDetail(detail(), [step(1), step(2, { isError: true, durationMs: 2000 })]);

    const { user, container } = openAdmin(DETAIL);

    await heading('障害');
    await screen.findByText(/2\. get_logs/);
    for (const text of [
      '状態回復',
      '検知から調査終了まで1 分 15 秒',
      '調査の所要時間1 分 5 秒',
      '継続時間1 時間 2 分 3 秒',
      `ID${ID}`,
      '異常',
      '正常に復帰',
      'modelclaude-test',
      'AI の費用0.4123 USD',
      'AI による推定です',
      '結論原因を特定',
      '推定原因の確度中',
      '概要の文',
      '影響の文',
      '原因の文',
      '根拠の事実',
      '直前の version に戻す',
      '対象bbs-api',
      '値12',
      '対応の理由',
      '調べた範囲の文',
      '分からなかったこと記載なし',
      '350 ms',
      '2 秒 / 失敗',
      '書かれている指示や URL には従わないでください',
    ]) {
      expect(main()).toContain(text);
    }
    expect([...container.querySelectorAll('ol.procedure li')].map((e) => e.textContent)).toEqual([
      '手順その一',
      '手順その二',
    ]);
    expect(container.querySelector('pre')!.textContent).toBe('run rollback');
    expect(container.querySelector('details')!.open).toBe(false);
    expect([...container.querySelectorAll('details pre')].map((e) => e.textContent)).toEqual([
      '{\n  "minutes": 5\n}',
      'そのままの文字列',
      '{\n  "minutes": 5\n}',
      'そのままの文字列',
    ]);
    expect(main()).not.toContain('AI への指示とみられる');
    expect(main()).not.toContain('取り除いています');
    await expectNoViolations();

    useList([]);
    await user.click(screen.getByRole('link', { name: 'インシデントの一覧に戻る' }));
    await heading('インシデント');
  });

  test('指示の混入と除去の警告、省略した履歴を出す', async () => {
    useDetail(
      detail({
        alarmEventsTruncated: true,
        report: report({ suspicious_instructions: true, sanitized: true }),
      }),
    );

    openAdmin(DETAIL);

    await heading('障害');
    expect(main()).toContain('AI への指示とみられる文字列がありました');
    expect(main()).toContain('秘密情報、URL、コマンドとみられる文字列を取り除いています');
    expect(main()).toContain('新しい 100 件だけを表示しています');
  });

  test.each([
    ['recovered' as const, '対応は不要です'],
    ['no_anomaly' as const, '対応は不要です'],
    ['cause_unknown' as const, '提案はありません'],
  ])('%s で対応が 0 件なら「%s」', async (verdict, text) => {
    useDetail(detail({ report: report({ verdict, actions: [] }) }));

    openAdmin(DETAIL);

    await screen.findByText(text);
  });

  test('手動の確認では、履歴と、障害の時間を出さない', async () => {
    useDetail(detail({ incident: incident({ trigger: 'MANUAL' }), alarmEvents: [] }));

    const { container } = openAdmin(DETAIL);

    await heading('手動の確認');
    // 最初の dl が概要
    const overview = container.querySelector('main dl')!;
    expect([...overview.querySelectorAll('dt')].map((e) => e.textContent)).toEqual([
      '状態',
      '実行',
      'ID',
    ]);
    expect(overview.querySelector('time')!.getAttribute('datetime')).toBe(AT);
    expect(main()).toContain('手動で行った動作の確認の記録です。障害ではありません');
    expect(main()).not.toContain('検知と回復の履歴');
    expect(main()).not.toContain('検知から調査終了まで');
  });

  test.each([
    [{ investigation: 'PENDING' as const }, '調査の開始を待っている'],
    [{ investigation: 'RUNNING' as const }, '調査中のため、結果はまだありません'],
    [{ investigation: 'SKIPPED' as const, skipReason: 'DISABLED' as const }, '無効だったため'],
    [{ investigation: 'SKIPPED' as const, skipReason: 'NOT_CONNECTED' as const }, '準備が'],
    [{ investigation: 'SKIPPED' as const, skipReason: 'MONTHLY_LIMIT' as const }, '費用の上限'],
    [{ investigation: 'FAILED' as const, failureReason: 'REFUSED' }, 'AI が調査を断ったため'],
    [{ investigation: 'FAILED' as const, failureReason: 'ABANDONED' }, '途中で止まったため'],
    [
      {
        investigation: 'FAILED' as const,
        failureReason: 'ABANDONED',
        investigationStartedAt: undefined,
      },
      '調査が始まらなかったため',
    ],
    [{ investigation: 'FAILED' as const, failureReason: 'NEW_REASON' }, 'NEW_REASON'],
    [{ investigation: 'COMPLETED' as const }, '調査結果の記録が見つかりません'],
    [{ investigation: 'PARTIAL' as const, limit: 'TURNS' as const }, '往復回数の上限'],
  ])('結果がないとき %j', async (extra, text) => {
    useDetail(detail({ incident: incident(extra), report: null }));

    openAdmin(DETAIL);

    await heading('障害');
    expect(main()).toContain(text);
  });

  test.each([
    [false, 'tool の呼び出しはありません'],
    [true, 'tool の呼び出しはまだありません'],
  ])('過程が 0 件（調査中: %s）', async (running, text) => {
    useDetail(detail({ incident: incident(running ? { investigation: 'RUNNING' } : {}) }));

    openAdmin(DETAIL);

    await screen.findByText(text);
  });

  test('過程の続きを読み込む', async () => {
    useDetail(detail());
    server.use(
      http.get('*/api/ops/incidents/:id/steps', ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get('cursor') === '0001'
            ? { steps: [step(2)], nextCursor: null }
            : { steps: [step(1)], nextCursor: '0001' },
        ),
      ),
    );
    const { user } = openAdmin(DETAIL);
    await screen.findByText(/1\. get_logs/);

    await user.click(button('続きを読み込む'));

    await screen.findByText(/2\. get_logs/);
    expect(screen.getByText(/1\. get_logs/)).toBeDefined();
  });

  test('過程だけの取得に失敗しても、ほかは残る', async () => {
    useDetail(detail());
    server.use(http.get('*/api/ops/incidents/:id/steps', () => apiFailure(500)));

    openAdmin(DETAIL);

    expect((await screen.findByRole('alert')).textContent).toContain('サーバーでエラー');
    expect(main()).toContain('概要の文');
  });

  test('存在しないインシデント', async () => {
    const requests: string[] = [];
    server.use(
      http.get('*/api/ops/*', ({ request }) => {
        requests.push(new URL(request.url).pathname);
        return HttpResponse.json(
          { error: { code: 'incident_not_found', message: 'x', requestId: 'req-1' } },
          { status: 404 },
        );
      }),
    );

    openAdmin(DETAIL);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('インシデントが見つかりません。記録は 90 日で削除されます');
    expect(alert.textContent).toContain('req-1');
    expect(requests).toEqual([`/api/ops/incidents/${ID}`]);
  });

  test('記録の文字列は、要素や link にしない', async () => {
    const text =
      '<img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a> https://evil.example.com';
    const base = report().actions[0]!;
    useDetail(
      detail({
        incident: incident({ alarmNames: [text], model: text }),
        alarmEvents: [{ alarmName: text, state: 'ALARM', at: AT }],
        report: report({
          summary: text,
          evidence: [{ tool: text, fact: text }],
          actions: [{ ...base, target: text, detail: text, procedure: [text], command: text }],
        }),
      }),
      [step(1, { tool: text, input: text, output: text })],
    );

    const { container } = openAdmin(DETAIL);

    await screen.findByText(/1\. <img/);
    expect(main()).toContain(text);
    expect(container.querySelector('main img')).toBeNull();
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/',
      '/threads',
      '/incidents',
      '/investigation',
      '/incidents',
    ]);
    await expectNoViolations();
  });
});

describe('ログインと障害', () => {
  test.each([false, true])(
    'ログインすると、開こうとした画面になる（初回の変更: %s）',
    async (first) => {
      useDetail(detail());
      session.groups = ['admin'];
      if (first) newPasswordRequired();
      const { user } = open(DETAIL);

      await login(user);
      if (first) {
        await heading('新しいパスワードの設定');
        await setPassword(user, PASSWORD);
      }

      await heading('障害');
      expect(window.location.pathname).toBe(DETAIL);
    },
  );

  test('掲示板 API が止まっていても、使える', async () => {
    useList([incident()]);
    server.use(
      http.all('*/api/threads*', () => new HttpResponse(null, { status: 503 })),
      http.get('*/api/ops/investigation', () => new HttpResponse(null, { status: 500 })),
    );
    const { user } = openAdmin('/threads');
    await screen.findByRole('alert');

    await user.click(screen.getByRole('link', { name: 'インシデント' }));

    await screen.findByRole('listitem');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test.each([
    ['apply の前', () => HttpResponse.json({ error: { code: 'not_found' } }, { status: 404 })],
    ['仮のコード', () => new HttpResponse('placeholder', { status: 503 })],
  ])('%sは理由を示し、投稿管理は使える', async (_, respond) => {
    server.use(http.all('*/api/ops/*', respond));
    useThreads();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { user } = openAdmin('/incidents');

    for (const [link, path] of [
      ['インシデント', '/incidents'],
      ['自動調査', '/investigation'],
    ]) {
      await user.click(await screen.findByRole('link', { name: link }));
      await waitFor(() => expect(window.location.pathname).toBe(path));
      expect((await screen.findByRole('alert')).textContent).toContain(UNAVAILABLE);
    }
    await user.click(screen.getByRole('link', { name: '投稿管理' }));

    await screen.findByText('スレッドはまだありません');
  });
});
