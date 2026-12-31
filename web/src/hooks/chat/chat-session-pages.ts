import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import type { ChatSessionCursor, ChatSessionPage } from '../../api/types/chat.types';

type Filters = { startDate: string; endDate: string; search: string };
type LoadPage = (
  params: Filters & {
    limit: number;
    cursor: ChatSessionCursor | null;
  },
) => Promise<ChatSessionPage>;
type Pages = InfiniteData<ChatSessionPage, ChatSessionCursor | null>;

/** 每页上限与后端 MAX_SESSION_PAGE_SIZE 一致。 */
export const CHAT_SESSION_PAGE_SIZE = 600;

export function chatSessionPages(filters: Filters, load: LoadPage) {
  return {
    queryKey: [
      'chat-sessions-optimized',
      filters.startDate,
      filters.endDate,
      filters.search,
    ] as const,
    queryFn: ({ pageParam }: { pageParam: ChatSessionCursor | null }) =>
      load({ ...filters, limit: CHAT_SESSION_PAGE_SIZE, cursor: pageParam }),
    initialPageParam: null as ChatSessionCursor | null,
    getNextPageParam: (last: ChatSessionPage) => last.nextCursor,
  };
}

function replaceHead(old: Pages, first: ChatSessionPage): Pages {
  if (!first.nextCursor || old.pages.length === 1) {
    return { pages: [first], pageParams: [null] };
  }

  // 新消息会把任意一页的会话提到顶部。保留被挤出首页的会话及原末页游标。
  const headIds = new Set(first.sessions.map((session) => session.chatId));
  const displaced = old.pages[0].sessions.filter((session) => !headIds.has(session.chatId));
  const tail = old.pages.slice(1).map((page, index) => {
    const sessions = page.sessions.filter((session) => !headIds.has(session.chatId));
    return { ...page, sessions: index === 0 ? [...displaced, ...sessions] : sessions };
  });
  return {
    pages: [first, ...tail],
    pageParams: [null, first.nextCursor, ...old.pageParams.slice(2)],
  };
}

/** SSE 仅重读当前筛选的首页。单独的请求键合并并发信号，不取消滚动翻页。 */
export async function refreshChatSessionHead(
  client: QueryClient,
  filters: Filters,
  load: LoadPage,
) {
  const { queryKey, queryFn } = chatSessionPages(filters, load);
  const state = client.getQueryState(queryKey);
  if (!state || state.fetchStatus !== 'idle') return;
  if (!state.data) {
    await client.refetchQueries({ queryKey, exact: true, type: 'active' });
    return;
  }
  const first = await client.fetchQuery({
    queryKey: ['chat-session-head', filters],
    queryFn: () => queryFn({ pageParam: null }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  client.setQueryData<Pages>(queryKey, (old) => old && replaceHead(old, first));
}
