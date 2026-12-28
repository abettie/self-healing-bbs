// このプロジェクトが投げるエラー。message は公開の log に出してよい内容だけにする
export class DeployError extends Error {
  override name = 'DeployError';
}

// 外部の処理の失敗。元の message には ARN などが入るので持ち回らない
class StepError extends DeployError {
  constructor(step: string, cause: unknown) {
    super(`${step}に失敗しました（${summarize(cause)}）`);
  }
}

const summarize = (error: unknown) => {
  const { name, $metadata } = (error ?? {}) as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = $metadata?.httpStatusCode;
  return `${name ?? 'Error'}${status ? `, HTTP ${status}` : ''}`;
};

export const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw error instanceof DeployError ? error : new StepError(name, error);
  }
};

export const describeError = (error: unknown) =>
  error instanceof DeployError ? error.message : `予期しないエラー（${summarize(error)}）`;
