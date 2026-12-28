import { SSMClient } from '@aws-sdk/client-ssm';
import { SafeError } from '@self-healing-bbs/shared';
import { afterEach, expect, test, vi } from 'vitest';
import { AppConfigError, createGetSettings } from './settings';

afterEach(() => vi.useRealTimers());

const path = '/self-healing-bbs/config/bbs';

const setup = (values: Record<string, string>, statusCode = 200) => {
  const handle = vi.fn(() =>
    Promise.resolve({
      response: {
        statusCode,
        headers: {},
        body: Buffer.from(
          JSON.stringify(
            statusCode === 200
              ? {
                  Parameters: Object.entries(values).map(([name, Value]) => ({
                    Name: `${path}/${name}`,
                    Value,
                  })),
                }
              : { __type: 'AccessDeniedException' },
          ),
        ),
      },
    }),
  );
  const ssmClient = new SSMClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
    requestHandler: { handle },
  });
  return { getSettings: createGetSettings({ ssmClient, path }), handle };
};

const valid = { 'title-max-length': '100', 'body-max-length': '10000' };

test('値を読み、60 秒間 cache する', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { getSettings, handle } = setup(valid);

  expect(await getSettings()).toEqual({ titleMaxLength: 100, bodyMaxLength: 10000 });
  vi.advanceTimersByTime(59_000);
  await getSettings();
  expect(handle).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(2_000);
  await getSettings();
  expect(handle).toHaveBeenCalledTimes(2);
});

test('値がなければ、既定値で補わずに失敗する', async () => {
  const { getSettings } = setup({ 'title-max-length': '100' });

  await expect(getSettings()).rejects.toThrow(
    new AppConfigError('Invalid application config: body-max-length is missing'),
  );
});

test.each(['', '0', '201', '1.5', '-1', '１００', '0x10', '1e3', ' 100', 'secret-value'])(
  '%j は不正な値',
  async (value) => {
    const { getSettings } = setup({ ...valid, 'title-max-length': value });

    const error = await getSettings().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SafeError);
    expect(error).toHaveProperty(
      'message',
      'Invalid application config: title-max-length must be an integer from 1 to 200',
    );
  },
);

test('AWS の失敗は、原因を残して失敗する', async () => {
  const { getSettings } = setup({}, 400);

  await expect(getSettings()).rejects.toMatchObject({
    name: 'GetParameterError',
    cause: { name: 'AccessDeniedException' },
  });
});

test('CONFIG_PATH がなければ失敗する', async () => {
  await expect(createGetSettings({ path: undefined })()).rejects.toThrow(AppConfigError);
});
