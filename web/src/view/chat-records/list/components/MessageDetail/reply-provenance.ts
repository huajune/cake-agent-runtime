import type { ChatMessage } from '../../../../../api/types/chat.types';

/**
 * 托管号侧消息的发出者归属。
 *
 * 原生来源优先。企微官方存档缺少来源时，只使用后台核过的 PeaShot 归属。
 * - human：真人回复，PeaShot 仅在个人号实时单聊且无发送许可时推断
 * - ai：Agent 通过托管平台或 PeaShot 发出（含复聊）
 * - auto：托管平台 SOP / 定时 / 建群等自动化消息，既非真人也非本 Agent
 */
export type ReplyProvenance = NonNullable<ChatMessage['replySender']> | 'auto';

const HUMAN_SOURCES = new Set(['MOBILE_PUSH', 'AGGREGATED_CHAT_MANUAL']);
const AI_SOURCES = new Set(['API_SEND', 'AI_REPLY']);
const AUTO_SOURCES = new Set([
  'AUTO_REPLY',
  'ADVANCED_GROUP_SEND_SOP',
  'NEW_CUSTOMER_ANSWER_SOP',
  'TAG_SOP',
  'SCHEDULED_MESSAGE',
  'AUTO_END_CONVERSATION',
  'API_GROUP_SEND',
  'MULTI_GROUP_FORWARD',
  'MULTI_GROUP_REPLAY',
  'OTHER_BOT_REPLY',
  'CREATE_GROUP',
]);

const REPLY_PROVENANCE_LABEL: Record<ReplyProvenance, string> = {
  human: '真人',
  ai: 'AI',
  auto: '自动',
};

export function getReplyLabel(provenance: ReplyProvenance, channel: ChatMessage['channelType']) {
  if (channel === 'wecom-peashot' && provenance !== 'auto') {
    return provenance === 'ai' ? 'AI 发送' : '真人发送';
  }
  return REPLY_PROVENANCE_LABEL[provenance];
}

export const REPLY_PROVENANCE_TITLE: Record<ReplyProvenance, string> = {
  human: '招募经理手动回复',
  ai: 'AI 自动回复',
  auto: '托管平台自动化消息（SOP / 定时 / 群操作）',
};

/**
 * 平台代发的操作类消息：入群邀请卡片由 Agent 工具经托管平台发出，回调 source 仍是
 * MOBILE_PUSH，与经理手动邀请无法区分，这类消息不打「真人」标。
 */
const PLATFORM_OPERATION_TYPES = new Set(['ROOM_INVITE', 'SYSTEM', 'WECOM_SYSTEM', 'REVOKE']);

/** 仅用于托管号侧的消息。来源不明时保留空白，不能按气泡方向推断。 */
export function getReplyProvenance(
  message: Pick<ChatMessage, 'source' | 'messageType' | 'channelType' | 'replySender'>,
): ReplyProvenance | undefined {
  const source = message.source;
  if (
    message.channelType === 'wecom-peashot' &&
    message.messageType === 'TEXT' &&
    source === 'UNKNOWN'
  ) {
    return message.replySender;
  }
  if (!source) return undefined;
  if (HUMAN_SOURCES.has(source)) {
    return message.messageType && PLATFORM_OPERATION_TYPES.has(message.messageType)
      ? undefined
      : 'human';
  }
  if (AI_SOURCES.has(source)) return 'ai';
  if (AUTO_SOURCES.has(source)) return 'auto';
  return undefined;
}
