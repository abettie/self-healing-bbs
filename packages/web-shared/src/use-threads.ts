import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { uniqueById } from './posts';
import { useBbsApi } from './use-bbs-api';

export const useThreads = () => {
  const api = useBbsApi();
  const query = useInfiniteQuery({
    queryKey: ['threads'],
    queryFn: ({ pageParam, signal }) => api.listThreads(pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
  const threads = query.data && uniqueById(query.data.pages.flatMap((page) => page.threads));
  return { query, threads };
};

export const useThread = (threadId: string) => {
  const api = useBbsApi();
  const queryClient = useQueryClient();
  const queryKey = ['thread', threadId];
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => api.getThread(threadId, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
  return {
    query,
    thread: query.data?.pages[0]?.thread,
    replies: uniqueById(query.data?.pages.flatMap((page) => page.replies) ?? []),
    // 読み込み済みの範囲を取り直す。失敗は query のエラーになり、投稿や削除の失敗にはしない
    reload: () => queryClient.invalidateQueries({ queryKey }),
    // 削除したスレッドの cache を捨てる
    discard: () => queryClient.removeQueries({ queryKey }),
  };
};
