import {
  StorageMessageType,
  StorageMessageSource,
  StorageContactType,
} from '@enums/storage-message.enum';

/**
 * 聊天消息记录（Supabase 存储格式）
 * @table chat_messages
 */
export interface ChatMessageRecord {
  chat_id: string;
  message_id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  candidate_name?: string;
  manager_name?: string;
  message_type?: StorageMessageType;
  source?: StorageMessageSource;
  is_room?: boolean;
  im_bot_id?: string;
  hosting_connection_id?: string;
  channel_type?: import('@/types/wecom-channel').WecomChannel | null;
  upstream_msgid?: string | null;
  archive_seq?: string | null;
  hosting_group_id?: string;
  hosting_observed_group_id?: string;
  tenant_id?: string | null;
  stride_chat_id?: string;
  stride_im_contact_id?: string;
  im_contact_id?: string;
  contact_type?: StorageContactType;
  is_self?: boolean;
  payload?: Record<string, unknown>;
  avatar?: string;
  /** 渠道回调中的 externalUserId，受渠道身份作用域约束。 */
  external_user_id?: string;
  /** 候选人消息只存历史、未交给 Agent 的原因（FilterReason）；NULL=已交给 Agent 或非候选人消息 */
  history_only_reason?: string | null;
}
