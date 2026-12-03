import { ConfigService } from '@nestjs/config';
import { MemoryConfig } from '@memory/memory.config';
import type { MemoryChatHistoryMessage } from '@memory/memory.ports';
import { MessageWindowService } from '@memory/short-term/message-window.service';
import type { ShortTermMessage } from '@memory/short-term/short-term.types';
import { parseTimeContextAt, stripTimeContext } from '@resolution/signal/markers';

/** 让各消费方的集成测试使用与生产相同的段裁剪和消息时间注入。 */
export async function readEpisodeWindow(
  messages: readonly ShortTermMessage[],
  options?: Parameters<MessageWindowService['getMessages']>[1],
) {
  const history = messages.map((message, index): MemoryChatHistoryMessage => {
    const timestamp = message.timestamp ?? parseTimeContextAt(message.content);
    if (timestamp == null || (message.role !== 'user' && message.role !== 'assistant')) {
      throw new Error('Episode fixture requires timestamped dialogue messages');
    }
    return {
      ...message,
      role: message.role,
      messageId: message.messageId ?? String(index),
      content: stripTimeContext(message.content),
      timestamp,
    };
  });
  const config = new MemoryConfig(
    new ConfigService({
      MEMORY_SETTLEMENT_GAP_DAYS: '7',
      MEMORY_HISTORY_WINDOW_DAYS: '7',
      AGENT_MAX_INPUT_CHARS: '24000',
    }),
  );
  const service = new MessageWindowService(
    {
      getChatHistory: async () => history,
      getChatHistoryInRange: jest.fn(),
    },
    config,
  );
  return service.getMessages('chat', options);
}
