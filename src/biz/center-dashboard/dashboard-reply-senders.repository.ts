import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { BaseRepository } from '@infra/supabase/base.repository';
import { SupabaseService } from '@infra/supabase/supabase.service';
import { replySenderSchema, WECOM_CHANNEL } from '@/types/wecom-channel';
import { StorageMessageSource, StorageMessageType } from '@enums/storage-message.enum';

const RPC = 'dashboard_peashot_reply_senders';
const chatResponse = z.looseObject({
  data: z.looseObject({
    chatId: z.string(),
    messages: z.array(z.looseObject({ messageId: z.string() })),
  }),
});
const sendersById = z.record(z.string(), replySenderSchema);

@Injectable()
export class DashboardReplySenders extends BaseRepository {
  protected readonly tableName = 'chat_messages';

  constructor(supabase: SupabaseService) {
    super(supabase);
  }

  // 此查询有独立的超时预算。PostgREST 将 fetch 的 TimeoutError 封装到 message 中。
  protected override isTransientReadError(error: unknown): boolean {
    if (error && typeof error === 'object') {
      if ('code' in error && error.code === '57014') return true;
      if ('name' in error && error.name === 'TimeoutError') return true;
      if (
        'message' in error &&
        typeof error.message === 'string' &&
        error.message.startsWith('TimeoutError:')
      )
        return true;
    }
    return super.isTransientReadError(error);
  }

  async annotate(response: unknown, tenantId: string | null): Promise<unknown> {
    const result = chatResponse.safeParse(response);
    if (!result.success) return response;
    const { chatId, messages } = result.data.data;
    const outgoing = messages.filter(
      (m) =>
        m.channelType === WECOM_CHANNEL.PEASHOT &&
        m.isSelf === true &&
        m.role === 'assistant' &&
        m.messageType === StorageMessageType.TEXT &&
        m.source === StorageMessageSource.UNKNOWN,
    );
    const operation = 'RPC:' + RPC;
    if (!outgoing.length || this.circuitBlocked(operation)) return response;

    // 归属只影响展示。查询失败时保留原消息，不重试、不把缺失回执当作手发。
    try {
      const { data, error } = await this.getClient()
        .rpc(RPC, {
          p_tenant_id: tenantId,
          p_chat_id: chatId,
          p_message_ids: outgoing.map((m) => m.messageId),
        })
        .abortSignal(AbortSignal.timeout(2500));
      if (error) throw error;
      const senders = new Map(Object.entries(sendersById.parse(data)));
      this.recordCircuitSuccess(operation);
      for (const message of outgoing) {
        const sender = senders.get(message.messageId);
        if (sender) message.replySender = sender;
      }
      return result.data;
    } catch (error) {
      this.noteOutcome(operation, error);
      this.logger.warn('无法核实 PeaShot 发送归属，保留原始聊天记录');
      return response;
    }
  }
}
