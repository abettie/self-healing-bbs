import { useAuth } from '@self-healing-bbs/web-shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { createOpsApi } from './ops-api';

export const useOpsApi = () => {
  const { request } = useAuth();
  return useMemo(() => createOpsApi(request), [request]);
};

export const useIncidents = () => {
  const api = useOpsApi();
  const query = useInfiniteQuery({
    queryKey: ['incidents'],
    queryFn: ({ pageParam, signal }) => api.listIncidents(pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
  // ページをまたいで重複したインシデントを除く
  const incidents = query.data && [
    ...new Map(
      query.data.pages.flatMap((page) => page.incidents).map((item) => [item.incidentId, item]),
    ).values(),
  ];
  return { query, incidents };
};

export const useIncident = (incidentId: string) => {
  const api = useOpsApi();
  return useQuery({
    queryKey: ['incident', incidentId],
    queryFn: ({ signal }) => api.getIncident(incidentId, signal),
  });
};

export const useSteps = (incidentId: string, enabled: boolean) => {
  const api = useOpsApi();
  return useInfiniteQuery({
    queryKey: ['steps', incidentId],
    queryFn: ({ pageParam, signal }) => api.listSteps(incidentId, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled,
  });
};
