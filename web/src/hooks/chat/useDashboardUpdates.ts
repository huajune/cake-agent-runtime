import { dashboardFetch } from '@/api/dashboard-session';
import { useEffect, useRef, useState } from 'react';

/** 后端只推刷新信号；业务数据仍通过当前账号组织范围的接口获取。 */
export function useDashboardUpdates(refresh: () => void) {
  const [connected, setConnected] = useState(false);
  // 日期或搜索条件变化时使用新回调，保留同一条事件流。
  const onRefresh = useRef(refresh);
  useEffect(() => {
    onRefresh.current = refresh;
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      try {
        const response = await dashboardFetch('/dashboard/events', {
          signal: controller.signal,
        });
        if (
          !response.ok ||
          !response.body ||
          !response.headers.get('content-type')?.includes('text/event-stream')
        )
          throw new Error('stream unavailable');
        setConnected(true);
        const reader = response.body.getReader();
        while (!controller.signal.aborted) {
          const { done } = await reader.read();
          if (done) break;
          if (document.visibilityState === 'visible') onRefresh.current();
        }
      } catch {
        /* 网络恢复后重连；不改用匿名数据库订阅。 */
      }
      if (!controller.signal.aborted) {
        setConnected(false);
        reconnect = setTimeout(() => void connect(), 5000);
      }
    };
    void connect();
    return () => {
      controller.abort();
      if (reconnect) clearTimeout(reconnect);
    };
  }, []);
  return connected;
}
