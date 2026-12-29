import { VERIFIED_HOSTING_ROUTE, type HostingRoute } from '@/types/hosting-route';
import {
  MessageType,
  ContactType,
  MessageSource,
  getMessageSourceDescription,
} from '@enums/message-callback.enum';
import type { WecomApiType } from '@shared-types/wecom-api.types';

export { ContactType, MessageSource, MessageType, getMessageSourceDescription };

/**
 * ========================================
 * Payload 接口定义（消息内容）
 * ========================================
 */

/**
 * 引用消息结构
 */
export interface QuoteMessage {
  messageId: string; // 被引用消息ID
  wxid: string; // 被引用人的wxid
  nickname: string; // 被引用人昵称
  type: string; // 消息类型
  content: unknown; // 消息内容
  timestamp: string; // 时间戳
}

/**
 * 文本消息 Payload (messageType=7)
 */
export interface TextPayload {
  text: string; // 消息内容
  pureText?: string; // 不含艾特信息的纯文本内容
  mention?: string[]; // 被@人的wxid列表
  quoteMessage?: QuoteMessage; // 引用消息
}

/**
 * 图片消息 Payload (messageType=6)
 * 参考文档: https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430967e0
 *
 * 注意：企业级回调使用 imageUrl，小组级回调使用 url
 */
export interface ImagePayload {
  sdkFileId?: string;
  url?: string; // 图片地址（小组级回调）
  imageUrl?: string; // 压缩图片地址（企业级回调，可能是缩略图）
  size?: number; // 图片大小（字节）
  width?: number; // 图片宽度
  height?: number; // 图片高度
  artworkUrl?: string; // 原图 URL（通过 loadArtWorkImage API 获取后回写）
}

/**
 * 文件消息 Payload (messageType=1)
 */
export interface FilePayload {
  sdkFileId?: string;
  name: string; // 文件名
  fileUrl?: string; // 文件下载URL
  size: number; // 文件大小（字节）
}

/**
 * 语音消息 Payload (messageType=2)
 * 参考文档: https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430967e0
 *
 * 注意：企业级回调使用 voiceUrl，小组级回调使用 url
 */
export interface VoicePayload {
  sdkFileId?: string;
  url?: string; // 语音地址（小组级回调）
  voiceUrl?: string; // 语音地址（企业级回调）
  wxVoiceUrl?: string; // 微信原始语音地址（silk 格式）
  duration?: number; // 时长（秒）
  text?: string; // STT 语音转文字结果
  md5?: string; // 文件 MD5
}

/**
 * 名片消息 Payload (messageType=3)
 */
export interface ContactCardPayload {
  avatar: string; // 头像URL
  name: string; // 姓名
  wxid: string; // 系统微信号
  weixin?: string; // 员工ID
  alias?: string; // 备注名
  nickname?: string; // 昵称
}

/**
 * 位置消息 Payload (messageType=8)
 */
export interface LocationPayload {
  name: string; // 位置名称
  address: string; // 详细地址
  latitude: string; // 纬度
  longitude: string; // 经度
  accuracy?: number; // 精度
}

/**
 * 表情消息 Payload (messageType=5)
 * 参考文档: https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430967e0
 */
export interface EmotionPayload {
  sdkFileId?: string;
  imageUrl?: string; // 表情图片地址
}

/**
 * 小程序消息 Payload (messageType=9)
 * 参考文档: https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430967e0
 */
export interface MiniProgramPayload {
  appId: string; // 小程序appid
  username: string; // 小程序用户名
  title: string; // 标题
  thumbUrl: string; // 缩略图URL
  pagePath?: string; // 页面路径
  description?: string; // 描述
  iconUrl?: string; // 图标URL
}

/**
 * 视频消息 Payload (messageType=13)
 */
export interface VideoPayload {
  videoUrl: string; // 视频URL
  duration: number; // 时长（秒）
  thumbnailUrl?: string; // 缩略图URL
}

/**
 * 链接消息 Payload (messageType=12)
 */
export interface LinkPayload {
  title: string; // 标题
  description?: string; // 描述
  url: string; // 链接URL
  thumbnailUrl?: string; // 缩略图URL
}

/**
 * 企微系统消息 Payload (messageType=10001)
 */
export interface WecomSystemPayload {
  // 根据实际需要定义企微系统消息的结构
  type: string;
  content: unknown;
}

/** 适配器归一化后的消息。保留既有队列字段，外部报文由各适配器单独校验。 */
export interface InboundMessage {
  /** 仅由受信存档适配器生成。Stride 入口清除所有内部属性。 */
  strideTarget?: import('@/types/wecom-channel').StrideTarget;
  memoryCorpId?: string;
  archive?: import('@/types/wecom-channel').ArchiveIdentity;
  historyReason?: import('@enums/message-filter.enum').HistoryOnlyReason;
  acceptedScope?: {
    tenantId: string;
    queueKey: string;
    revision: number;
    corpRevision: number;
    /** 存档关闭聚合时按接收顺序逐条处理，不与相邻输入合批。 */
    single?: true;
    /** 复用另一来源的历史主键时，归属复核仍用本次回调的原始消息号。 */
    sourceMessageId?: string;
  };
  /** 来源连接由接收端填写。旧队列中没有此字段。 */
  connectionId?: string;
  orgId: string; // 企业ID

  groupId?: string; // 小组ID（可选）

  token: string; // 企业级token

  botId: string; // bot账号ID

  botUserId?: string; // bot用户ID（可选）

  imBotId: string; // 托管账号成员的系统wxid

  chatId: string; // 对话ID（表示一个bot和一个客户）

  imContactId?: string; // 联系人的系统ID（企业级接口使用，私聊时有值）

  messageType: MessageType; // 消息类型（0-17、9999、10000-10002）

  messageId: string; // 消息ID

  externalRequestId?: string; // 发送接口透传的幂等/关联键

  timestamp: string; // 消息时间戳

  isSelf?: boolean; // 是否托管账号自己发送（可选字段，企微回调中可能缺失）

  source: MessageSource; // 消息来源（0-15）
  /** Set by the adapter, never trusted as authentication. */
  _sourceInferred?: boolean;

  contactType: ContactType; // 客户类型（0-3）

  payload:
    | TextPayload
    | ImagePayload
    | FilePayload
    | VoicePayload
    | ContactCardPayload
    | EmotionPayload
    | LocationPayload
    | MiniProgramPayload
    | VideoPayload
    | LinkPayload
    | WecomSystemPayload
    | Record<string, unknown>; // 消息内容（根据messageType变化）

  // 群聊相关字段（仅群聊消息返回）
  imRoomId?: string; // 群聊的系统 room ID
  roomName?: string; // 群聊名称
  roomWecomChatId?: string; // 群聊的企微 chatId

  // 其他可选字段
  contactName?: string; // 客户名称
  externalUserId?: string; // 外部用户ID
  coworker?: boolean; // 是否为同事
  avatar?: string; // 头像URL

  // 内部标记（用于动态 API 选择，不参与验证）
  _apiType?: WecomApiType; // API 类型标记（企业级 or 小组级）
  [VERIFIED_HOSTING_ROUTE]?: HostingRoute;
  _receivedAtMs?: number; // 服务端实际接收时间（内部字段，不参与回调校验）
}

/**
 * ========================================
 * 类型守卫函数
 * ========================================
 */

/**
 * 判断 payload 是否为文本消息
 */
export function isTextPayload(type: MessageType, payload: unknown): payload is TextPayload {
  return (
    type === MessageType.TEXT && !!payload && typeof (payload as TextPayload).text === 'string'
  );
}

/**
 * 判断 payload 是否为图片消息
 */
export function isImagePayload(type: MessageType, payload: unknown): payload is ImagePayload {
  if (type !== MessageType.IMAGE || !payload) return false;
  const p = payload as Record<string, unknown>;
  return !!p.sdkFileId || typeof p.url === 'string' || typeof p.imageUrl === 'string';
}

/**
 * 判断 payload 是否为文件消息
 */
export function isFilePayload(type: MessageType, payload: unknown): payload is FilePayload {
  return (
    type === MessageType.FILE &&
    !!payload &&
    (!!(payload as FilePayload).sdkFileId || typeof (payload as FilePayload).fileUrl === 'string')
  );
}

/**
 * 判断 payload 是否为语音消息
 */
export function isVoicePayload(type: MessageType, payload: unknown): payload is VoicePayload {
  if (type !== MessageType.VOICE || !payload) return false;
  const p = payload as Record<string, unknown>;
  return (
    (typeof p.text === 'string' && !!p.text.trim()) ||
    !!p.sdkFileId ||
    typeof p.url === 'string' ||
    typeof p.voiceUrl === 'string'
  );
}

/**
 * 判断 payload 是否为表情消息
 */
export function isEmotionPayload(type: MessageType, payload: unknown): payload is EmotionPayload {
  return (
    type === MessageType.EMOTION &&
    !!payload &&
    (!!(payload as EmotionPayload).sdkFileId ||
      typeof (payload as EmotionPayload).imageUrl === 'string')
  );
}

/**
 * 判断 payload 是否为小程序消息
 */
export function isMiniProgramPayload(
  type: MessageType,
  payload: unknown,
): payload is MiniProgramPayload {
  return (
    type === MessageType.MINI_PROGRAM &&
    !!payload &&
    typeof (payload as MiniProgramPayload).title === 'string'
  );
}

/**
 * 判断 payload 是否为视频消息
 */
export function isVideoPayload(type: MessageType, payload: unknown): payload is VideoPayload {
  return (
    type === MessageType.VIDEO &&
    !!payload &&
    typeof (payload as VideoPayload).videoUrl === 'string'
  );
}

/**
 * 判断 payload 是否为链接消息
 */
export function isLinkPayload(type: MessageType, payload: unknown): payload is LinkPayload {
  return type === MessageType.LINK && !!payload && typeof (payload as LinkPayload).url === 'string';
}

/**
 * 判断 payload 是否为位置消息
 */
export function isLocationPayload(type: MessageType, payload: unknown): payload is LocationPayload {
  return (
    type === MessageType.LOCATION &&
    !!payload &&
    typeof (payload as LocationPayload).address === 'string'
  );
}

/**
 * 判断 payload 是否为企微系统消息
 */
export function isWecomSystemPayload(
  type: MessageType,
  payload: unknown,
): payload is WecomSystemPayload {
  return (
    type === MessageType.WECOM_SYSTEM &&
    !!payload &&
    typeof (payload as WecomSystemPayload).type === 'string'
  );
}
