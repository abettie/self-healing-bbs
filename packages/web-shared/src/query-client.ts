import { QueryClient } from '@tanstack/react-query';

// 障害を隠さないように自動では再試行せず、offline でも要求を保留せずに失敗させる
export const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        networkMode: 'always',
      },
    },
  });
