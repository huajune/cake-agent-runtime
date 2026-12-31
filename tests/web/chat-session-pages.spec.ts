import { InfiniteQueryObserver, QueryClient } from '../../web/node_modules/@tanstack/react-query';
import type { ChatSessionCursor, ChatSessionPage } from '../../web/src/api/types/chat.types';
import {
  chatSessionPages,
  refreshChatSessionHead,
} from '../../web/src/hooks/chat/chat-session-pages';

const filters = { startDate: '2026-12-02', endDate: '2026-12-31', search: '小组' };

function page(ids: string[], next: string | null, total = 12): ChatSessionPage {
  return {
    sessions: ids.map((chatId) => ({ chatId, messageCount: 1 })),
    nextCursor: next ? { chatId: next, timestamp: '2026-12-30T12:00:00Z' } : null,
    total,
  };
}

describe('聊天列表实时刷新', () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30000 } },
  });
  afterEach(() => client.clear());

  it('翻到第五页后只请求首页，保留挤出首页的会话，去重上浮会话并沿原游标继续翻页', async () => {
    const load = jest.fn(async ({ cursor }: { cursor: ChatSessionCursor | null }) => {
      const start = cursor ? Number(cursor.chatId) + 1 : 1;
      return page([String(start), String(start + 1)], String(start + 1));
    });
    const options = chatSessionPages(filters, load);
    const observer = new InfiniteQueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    try {
      await observer.refetch();
      for (let i = 1; i < 5; i++) await observer.fetchNextPage();
      expect(observer.getCurrentResult().data.pages).toHaveLength(5);

      load.mockClear();
      const fresh = page(['new', '9'], '9', 13);
      fresh.sessions[1].messageCount = 2;
      load.mockResolvedValueOnce(fresh);
      await refreshChatSessionHead(client, filters, load);
      expect(load).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledWith({ ...filters, limit: 600, cursor: null });
      const pages = observer.getCurrentResult().data.pages;
      expect(pages[0]).toEqual(fresh);
      expect(pages.flatMap((p) => p.sessions.map((s) => s.chatId))).toEqual([
        'new',
        '9',
        '1',
        '2',
        '3',
        '4',
        '5',
        '6',
        '7',
        '8',
        '10',
      ]);
      await observer.fetchNextPage();
      expect(load).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: pages[4].nextCursor }),
      );
      expect(observer.getCurrentResult().data.pages[5].sessions[0].chatId).toBe('11');
    } finally {
      unsubscribe();
    }
  });

  it('并发刷新只发一次请求，旧筛选保持原样，首页已含全部会话时清除旧尾页', async () => {
    const load = jest.fn(async () => page(['fresh'], null, 1));
    const { queryKey } = chatSessionPages(filters, load);
    const other = chatSessionPages({ ...filters, search: '' }, load).queryKey;
    const old = { pages: [page(['a'], 'a'), page(['b'], null)], pageParams: [null, null] };
    client.setQueryData(queryKey, old);
    client.setQueryData(other, old);
    await Promise.all([
      refreshChatSessionHead(client, filters, load),
      refreshChatSessionHead(client, filters, load),
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(other)).toEqual(old);
    expect(client.getQueryData(queryKey)).toEqual({
      pages: [page(['fresh'], null, 1)],
      pageParams: [null],
    });
  });

  it('首次加载失败后，下次信号重新拉取当前筛选的首页', async () => {
    const load = jest.fn(async () => page(['a'], null)).mockRejectedValueOnce(new Error('timeout'));
    const observer = new InfiniteQueryObserver(client, chatSessionPages(filters, load));
    const unsubscribe = observer.subscribe(() => {});
    try {
      const initial = await observer.refetch();
      expect(initial.isError).toBe(true);
      await refreshChatSessionHead(client, filters, load);
      expect(load).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().data.pages).toEqual([page(['a'], null)]);
    } finally {
      unsubscribe();
    }
  });

  it('翻页中不打断请求，刷新失败不丢失已加载的页面', async () => {
    const load = jest.fn(async () => page(['a'], 'a'));
    const options = chatSessionPages(filters, load);
    const observer = new InfiniteQueryObserver(client, options);
    await observer.refetch();
    load.mockResolvedValueOnce(page(['b'], null));
    const pending = observer.fetchNextPage();
    await refreshChatSessionHead(client, filters, load);
    const { data } = await pending;
    expect(data.pages).toEqual([page(['a'], 'a'), page(['b'], null)]);
    expect(load).toHaveBeenCalledTimes(2);
    load.mockRejectedValueOnce(new Error('timeout'));
    await expect(refreshChatSessionHead(client, filters, load)).rejects.toThrow('timeout');
    expect(client.getQueryData(options.queryKey)).toEqual(data);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
