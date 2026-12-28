import { useMemo } from 'react';
import { useAuth } from './auth-provider';
import { createBbsApi } from './bbs-api';

export const useBbsApi = () => {
  const { request } = useAuth();
  return useMemo(() => createBbsApi(request), [request]);
};
