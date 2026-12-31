import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getChatSessionsOptimized } from '@/api/services/chat.service';
import { refreshChatSessionHead } from './chat-session-pages';
import { useDashboardUpdates } from './useDashboardUpdates';

export function useRealtimeChatRecords(startDate: string, endDate: string, search: string) {
  const queryClient = useQueryClient();
  const [activeChatIds] = useState<Set<string>>(() => new Set());
  const refresh = useCallback(() => {
    void refreshChatSessionHead(
      queryClient,
      { startDate, endDate, search },
      getChatSessionsOptimized,
    ).catch(() => {
      /* 保留已有分页，等待下一次刷新信号。 */
    });
    void queryClient.invalidateQueries({ queryKey: ['chat-session-messages'] });
    void queryClient.invalidateQueries({ queryKey: ['chat-summary-stats'] });
  }, [queryClient, startDate, endDate, search]);
  const isLive = useDashboardUpdates(refresh);
  return { isLive, activeChatIds };
}
