import { createApi } from '@self-healing-bbs/shared/api';
import { registerPostRoutes } from './routes';

export const createApp = ({
  logger,
  ...posts
}: Parameters<typeof createApi>[0] & Parameters<typeof registerPostRoutes>[1]) => {
  const app = createApi({ logger });

  app.get('/api/me', (c) => c.json(c.get('user')));
  registerPostRoutes(app, posts);

  return app;
};
