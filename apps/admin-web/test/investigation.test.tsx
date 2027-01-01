import type { InvestigationControl } from '@self-healing-bbs/incident-store/types';
import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { apiFailure, button, expectNoViolations, heading, openAdmin, server } from './support';

const ENABLE = '自動調査を有効にする';
const DISABLE = '自動調査を無効にする';

const control = (
  setting: Partial<InvestigationControl['setting']> = {},
  usage: Partial<InvestigationControl['usage']> = {},
): InvestigationControl => ({
  setting: { enabled: false, version: null, updatedAt: null, updatedBy: null, ...setting },
  usage: {
    month: '2026-12',
    spentUsd: 1.25,
    limitUsd: 5,
    perInvestigationUsd: 1,
    limitReached: false,
    ...usage,
  },
});

const enabled = control({
  enabled: true,
  version: 1,
  updatedAt: '2026-12-28T01:00:00.000Z',
  updatedBy: 'boss',
});

/** GET は現在の値を返し、PUT は body を記録する */
const useControl = (initial: InvestigationControl, put?: () => Response | Promise<Response>) => {
  const state = { current: initial, gets: 0, bodies: [] as unknown[] };
  server.use(
    http.get('*/api/ops/investigation', () => {
      state.gets += 1;
      return HttpResponse.json(state.current);
    }),
    http.put('*/api/ops/investigation', async ({ request }) => {
      state.bodies.push(await request.json());
      if (put) return put();
      state.current = state.current.setting.enabled ? control({ version: 2 }) : enabled;
      return HttpResponse.json({ setting: state.current.setting });
    }),
  );
  return state;
};

const confirmWith = (answer = true) => vi.spyOn(window, 'confirm').mockReturnValue(answer);
const main = () => screen.getByRole('main').textContent;
const findButton = (name: string) => screen.findByRole('button', { name });

describe('自動調査', () => {
  test('状態、説明、費用を出す', async () => {
    useControl(control());

    openAdmin('/investigation');

    await findButton(ENABLE);
    for (const text of [
      '自動調査無効',
      'まだ変更されていません（初期値は無効）',
      'すでに作成済みのインシデントは調査されません',
      '1.2500 / 5 USD',
      '2026-12（UTC）',
      '調査中のものは 1 件 1 USD として数えます',
    ]) {
      expect(main()).toContain(text);
    }
    expect(main()).not.toContain('月が変わるまで');
    await expectNoViolations();
  });

  test('変更した人と、上限に達したことを出す', async () => {
    useControl(control(enabled.setting, { spentUsd: 0, limitReached: true }));

    openAdmin('/investigation');

    await findButton(DISABLE);
    expect(main()).toContain('自動調査有効');
    expect(main()).toContain('boss');
    expect(main()).toContain('0 / 5 USD');
    expect(main()).toContain('月が変わるまで調査は行われません');
  });

  test('確認で取り消すと、送らない', async () => {
    const state = useControl(control());
    const confirm = confirmWith(false);
    const { user } = openAdmin('/investigation');

    await user.click(await findButton(ENABLE));

    const message = confirm.mock.calls[0]![0];
    for (const text of ['1 件で最大 1 USD', '月に 5 USD まで', '作成済み']) {
      expect(message).toContain(text);
    }
    expect(state.bodies).toEqual([]);
  });

  test('有効にして、無効にする', async () => {
    const state = useControl(control());
    const confirm = confirmWith();
    const { user } = openAdmin('/investigation');

    await user.click(await findButton(ENABLE));
    await findButton(DISABLE);
    expect(screen.getByRole('status').textContent).toBe('自動調査を有効にしました');

    await user.click(button(DISABLE));
    await findButton(ENABLE);

    expect(confirm.mock.calls[1]![0]).toContain('以後に検知した障害は調査されません');
    expect(confirm.mock.calls[1]![0]).toContain('実行中の調査は止まりません');
    expect(state.bodies).toEqual([{ enabled: true, version: null }, { enabled: false }]);
    expect(screen.getByRole('status').textContent).toBe('自動調査を無効にしました');
  });

  test.each([
    ['409', () => apiFailure(409), 'ほかの変更と重なりました'],
    ['通信の失敗', () => HttpResponse.error(), '通信できません'],
  ])('%sは理由を出し、取り直す', async (_, respond, text) => {
    const state = useControl(control({ version: 3 }), respond);
    confirmWith();
    const { user } = openAdmin('/investigation');
    await user.click(await findButton(ENABLE));

    expect((await screen.findByRole('alert')).textContent).toContain(text);
    await waitFor(() => expect(button(ENABLE)).toHaveProperty('disabled', false));
    expect(state.bodies).toEqual([{ enabled: true, version: 3 }]);
    expect(state.gets).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('自動調査を有効にしました')).toBeNull();
  });

  test('連打しても、送るのは 1 回', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const state = useControl(control(), async () => {
      await released;
      return HttpResponse.json({ setting: enabled.setting });
    });
    confirmWith();
    const { user } = openAdmin('/investigation');
    await heading('自動調査');

    await user.dblClick(await findButton(ENABLE));
    expect(button(ENABLE)).toHaveProperty('disabled', true);
    release();

    await screen.findByText('自動調査を有効にしました');
    expect(state.bodies).toHaveLength(1);
  });
});
