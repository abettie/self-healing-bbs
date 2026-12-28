import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import type { SSMClient } from '@aws-sdk/client-ssm';
import type { createLogger } from '@self-healing-bbs/shared';
import type { Context } from 'aws-lambda';
import { createApiClient } from './api-client';
import type { ApiClient, Post, ThreadSummary } from './api-client';
import { createGetCredentials } from './credentials';
import { login } from './login';
import { ProbeError, toProbeError } from './probe-error';
import type { Stage } from './probe-error';

export const PROBE_TITLE = '【自動監視】動作確認の投稿です（自動で削除されます）';
export const PROBE_BODY = '外形監視が 1 分ごとに作成し、すぐに削除する投稿です。';

// Lambda の timeout（30 秒）より前に打ち切り、log に残す
const DEADLINE_MS = 25_000;
// これより新しい投稿は、重なって動いた別の実行が使っているとみなす
const IN_USE_MS = 30_000;

export interface ProbeConfig {
  bbsUrl: string;
  userPoolId: string;
  userPoolClientId: string;
  credentialsParameter: string;
}

export const createHandler = ({
  config,
  logger,
  cognitoClient,
  ssmClient,
  fetch,
  now = Date.now,
}: {
  config: ProbeConfig;
  logger: ReturnType<typeof createLogger>;
  cognitoClient: CognitoIdentityProviderClient;
  ssmClient: SSMClient;
  fetch: typeof globalThis.fetch;
  now?: () => number;
}) => {
  const getCredentials = createGetCredentials({ ssmClient, name: config.credentialsParameter });
  // この実行環境で削除に失敗した投稿。次の実行で消し直す
  const leftovers = new Set<string>();

  const cleanUp = async (api: ApiClient, threads: ThreadSummary[]): Promise<number> => {
    const stale = new Set(
      threads
        .filter(
          (thread) =>
            thread.canDelete &&
            thread.title === PROBE_TITLE &&
            now() - Date.parse(thread.createdAt) > IN_USE_MS,
        )
        .map((thread) => thread.id),
    );
    const targets = new Set([...stale, ...leftovers]);
    for (const id of targets) {
      try {
        await api.remove('cleanup', id, stale.has(id) ? 'never' : 'always');
      } catch (error) {
        leftovers.add(id);
        throw error;
      }
      leftovers.delete(id);
    }
    return targets.size;
  };

  return async (_event?: unknown, context?: Context): Promise<{ ok: true }> => {
    if (context) logger.addContext(context);
    const startedAt = now();
    let stage: Stage = 'credentials';
    let deleteFailed: true | undefined;

    try {
      const credentials = await getCredentials();
      stage = 'login';
      const token = await login({
        client: cognitoClient,
        userPoolId: config.userPoolId,
        clientId: config.userPoolClientId,
        credentials,
      });
      const api = createApiClient({
        fetch,
        baseUrl: config.bbsUrl,
        token,
        deadline: startedAt + DEADLINE_MS,
        now,
      });
      stage = 'list';
      const threads = await api.list();
      stage = 'cleanup';
      const cleanedUp = await cleanUp(api, threads);

      stage = 'create';
      const input = { title: PROBE_TITLE, body: PROBE_BODY };
      const created = await api.create(input);
      const { id } = created.value;
      const matches = (post: Post) =>
        post.id === id && post.title === input.title && post.body === input.body;

      // 作成できた後は、確認に失敗しても削除する
      let failure: ProbeError | undefined;
      try {
        if (!matches(created.value)) throw created.mismatch();
        stage = 'detail';
        const detail = await api.detail(id);
        if (!matches(detail.value)) throw detail.mismatch();
      } catch (error) {
        failure = toProbeError(stage, error);
      }
      stage = 'delete';
      try {
        await api.remove('delete', id, 'after-retry');
      } catch (error) {
        leftovers.add(id);
        if (failure) deleteFailed = true;
        else failure = toProbeError(stage, error);
      }
      if (failure) throw failure;

      logger.info('Probe succeeded', {
        event: 'probe_succeeded',
        durationMs: now() - startedAt,
        cleanedUp,
      });
      return { ok: true };
    } catch (error) {
      const failure = toProbeError(stage, error);
      logger.error('Probe failed', {
        event: 'probe_failed',
        stage: failure.stage,
        reason: failure.reason,
        status: failure.status,
        apiRequestId: failure.apiRequestId,
        challengeName: failure.challengeName,
        durationMs: now() - startedAt,
        deleteFailed,
        error: failure.origin,
      });
      throw failure;
    }
  };
};
