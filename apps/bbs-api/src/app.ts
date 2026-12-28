import { createApi } from '@self-healing-bbs/shared/api';

export const createApp = ({ logger }: Parameters<typeof createApi>[0]) => {
  const app = createApi({ logger });

  app.get('/api/me', (c) => c.json(c.get('user')));

  return app;
};
