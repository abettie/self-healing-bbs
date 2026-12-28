import { createBbsApi, useAuth } from '@self-healing-bbs/web-shared';
import { useMemo } from 'react';

export const useBbsApi = () => {
  const { request } = useAuth();
  return useMemo(() => createBbsApi(request), [request]);
};
