import { createApi, requireAdmin } from '@self-healing-bbs/shared/api';
import { registerOpsRoutes } from './routes';

export const createApp = ({
  logger,
  store,
}: Parameters<typeof createApi>[0] & Pick<Parameters<typeof registerOpsRoutes>[1], 'store'>) => {
  const app = createApi({ logger });

  // 存在しない path も含めて、すべて管理者だけにする
  app.use('*', requireAdmin);
  registerOpsRoutes(app, { logger, store });

  return app;
};
