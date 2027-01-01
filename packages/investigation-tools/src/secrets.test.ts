import { expect, test } from 'vitest';
import { ALL_CALLS, SECRETS, setup, trailEvent } from './test-support';

test('返さないはずの値は、出力にも入力の記録にも現れない', async () => {
  const { tools } = setup({
    LookupEventsCommand: () => ({
      Events: [
        trailEvent(),
        trailEvent({ requestParameters: { functionName: SECRETS.console } }),
        trailEvent({
          requestParameters: {
            functionName: 'shbbs-bbs-api',
            roleName: 'abc123api E1DISTRIBUTION /self-healing-bbs/config/bbs',
            principal: `${SECRETS.email} ${SECRETS.account} ${SECRETS.ip} ${SECRETS.token}`,
          },
        }),
      ],
    }),
  });
  const records = await tools.execute(
    ALL_CALLS.map(([name, input], index) => ({ id: `toolu_${index}`, name, input })),
  );

  const text = JSON.stringify(records);
  for (const [name, secret] of Object.entries(SECRETS)) {
    expect(text.includes(secret), name).toBe(false);
  }
});

test('検証に失敗した入力の記録からも、秘密情報を除く', async () => {
  const { call } = setup();
  const { record } = await call('get_alarms', {
    [SECRETS.account]: `${SECRETS.email} ${SECRETS.ip} ${SECRETS.token}`,
    password: SECRETS.env,
  });

  expect(record.isError).toBe(true);
  for (const secret of Object.values(SECRETS)) {
    expect(record.input + record.output).not.toContain(secret);
  }
});
