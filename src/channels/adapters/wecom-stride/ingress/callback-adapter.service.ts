import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import {
  InboundMessage,
  MessageSource,
  ContactType,
} from '@channels/gateway/contracts/inbound-message';
import {
  EnterpriseMessageCallbackInput,
  EnterpriseMessageCallbackInputSchema,
  GroupMessageCallbackInput,
  GroupMessageCallbackWrapperSchema,
} from './message-callback.schema';
import { z } from 'zod';
import { LEGACY_GROUP_CORP_ID } from '../credentials/group-route-credentials.service';
import type { WecomApiType } from '@shared-types/wecom-api.types';
import { WECOM_API_TYPE } from '@shared-types/wecom-api.types';

/**
 * 消息回调适配器服务
 * 负责将小组级回调格式转换为企业级统一格式
 *
 * 设计理念：
 * - 适配器模式：统一两种不同的回调格式
 * - 向后兼容：保持现有业务逻辑不变
 * - 字段映射：处理字段名称差异和数据类型转换
 */
@Injectable()
export class MessageCallbackAdapterService {
  private readonly logger = new Logger(MessageCallbackAdapterService.name);

  /**
   * 检测回调格式类型
   * @param body 原始回调数据
   * @returns 'enterprise' | 'group' | 'unknown'
   */
  detectCallbackType(body: unknown): WecomApiType | 'unknown' {
    if (!body || typeof body !== 'object') {
      return 'unknown';
    }

    const obj = body as Record<string, unknown>;

    // 企业级回调特征：有 orgId 字段且数据在顶层
    if (typeof obj.orgId === 'string' && obj.messageType !== undefined) {
      return WECOM_API_TYPE.ENTERPRISE;
    }

    // 小组级回调特征：有 data 字段且 data 内有 type 字段
    const data = obj.data;
    if (
      data &&
      typeof data === 'object' &&
      (data as Record<string, unknown>).type !== undefined &&
      typeof (data as Record<string, unknown>).messageId === 'string'
    ) {
      return WECOM_API_TYPE.GROUP;
    }

    return 'unknown';
  }

  /**
   * 将小组级回调转换为企业级格式
   * @param groupCallback 小组级回调数据
   * @returns 企业级格式的回调数据
   */
  convertGroupToEnterprise(groupCallback: GroupMessageCallbackInput): InboundMessage {
    this.logger.debug(`转换小组级回调为企业级格式: messageId=${groupCallback.messageId}`);
    const isSelf = this.resolveIsSelf({
      isSelf: groupCallback.isSelf,
      imBotId: groupCallback.botWxid,
      imContactId: groupCallback.contactId,
      source: groupCallback.source,
      externalRequestId: groupCallback.externalRequestId,
      coworker: groupCallback.coworker,
    });

    // 字段名称映射和转换
    const enterpriseCallback: InboundMessage = {
      // 企业级特有字段（小组级没有，使用默认值）
      orgId: LEGACY_GROUP_CORP_ID, // 保留既有记忆/账本命名空间，不把它当作企业身份
      groupId: undefined, // 小组级没有此字段
      source: groupCallback.source ?? this.inferSourceFromGroupCallback(groupCallback),
      _sourceInferred: groupCallback.source == null,

      // 字段名称映射
      messageType: groupCallback.type, // type → messageType
      imContactId: groupCallback.contactId, // contactId → imContactId
      imBotId: groupCallback.botWxid, // botWxid → imBotId
      botUserId: groupCallback.botWeixin, // botWeixin → botUserId

      // 时间戳转换（小组级是数字，企业级是字符串）
      timestamp: groupCallback.timestamp.toString(),

      // 直接映射的字段
      token: groupCallback.token,
      botId: groupCallback.botId,
      chatId: groupCallback.chatId,
      messageId: groupCallback.messageId,
      externalRequestId: groupCallback.externalRequestId,
      contactType: groupCallback.contactType,
      payload: groupCallback.payload,
      avatar: groupCallback.avatar,
      contactName: groupCallback.contactName,
      isSelf,
      externalUserId:
        groupCallback.customerExternalUserId ??
        (isSelf === false ? (groupCallback.externalUserId ?? undefined) : undefined),
      coworker: groupCallback.coworker,

      // 群聊相关字段（小组级独有）
      imRoomId: groupCallback.roomId,
      roomName: groupCallback.roomTopic,
      roomWecomChatId: groupCallback.roomWecomChatId ?? undefined,

      // 内部标记：标识为小组级回调转换而来（用于动态 API 选择）
      _apiType: WECOM_API_TYPE.GROUP,
    };

    this.logger.debug(
      `转换完成: orgId=${enterpriseCallback.orgId}, messageType=${enterpriseCallback.messageType}`,
    );

    return enterpriseCallback;
  }

  /**
   * 统一处理回调数据（自动检测并转换）
   * @param body 原始回调数据（可能是企业级或小组级）
   * @returns 统一的企业级格式数据
   */
  normalizeCallback(body: unknown): InboundMessage | null {
    const callbackType = this.detectCallbackType(body);

    this.logger.log(`检测到回调类型: ${callbackType}`);

    switch (callbackType) {
      case WECOM_API_TYPE.ENTERPRISE: {
        const row = this.parseOrThrow(EnterpriseMessageCallbackInputSchema, body, callbackType);
        if (row.imRoomId || row.roomName || !this.isExternal(row)) return null;
        return this.normalizeEnterpriseCallback(row);
      }
      case WECOM_API_TYPE.GROUP:
        // 小组级格式，需要转换
        const wrapper = this.parseOrThrow(GroupMessageCallbackWrapperSchema, body, callbackType);
        if (wrapper.data.roomId || wrapper.data.roomTopic || !this.isExternal(wrapper.data))
          return null;
        const converted = this.convertGroupToEnterprise(wrapper.data);
        this.logger.debug(`小组级回调：设置 _apiType='group'（将使用小组级 API）`);
        return converted;

      case 'unknown':
        this.logger.warn('未知的回调格式，拒绝处理');
        throw new HttpException(
          {
            code: 'INVALID_MESSAGE_CALLBACK',
            message: 'Invalid message callback payload',
            details: {
              callbackType,
            },
          },
          HttpStatus.BAD_REQUEST,
        );
    }
  }

  private isExternal(row: EnterpriseMessageCallbackInput | GroupMessageCallbackInput): boolean {
    // Stride 己方回推（isSelf=true）里的联系人字段描述的是发件员工本人，可能同时携带 coworker=true；
    // 放行己方单聊后由下游 wecom_conversation 按已有外部客户会话归属，内部同事单聊不会触发业务副作用。
    return (
      (!row.coworker || row.isSelf === true) &&
      !row.roomWecomChatId &&
      (row.contactType === ContactType.PERSONAL_WECHAT ||
        row.contactType === ContactType.ENTERPRISE_WECHAT)
    );
  }

  private resolveIsSelf(input: {
    isSelf?: boolean;
    imBotId: string;
    imContactId?: string;
    source?: MessageSource;
    externalRequestId?: string;
    coworker?: boolean;
  }): boolean | undefined {
    if (input.isSelf !== undefined) {
      return input.isSelf;
    }
    // Stride 线上候选人来信回调常省略 isSelf；仅当无己方/同事/出站特征时规范化为 false，
    // 方向不明的报文保持 undefined，交由入站网关以 unverified_sender_direction 拒收。
    const senderMatchesBot = Boolean(
      input.imContactId && input.imContactId.trim() === input.imBotId.trim(),
    );
    const isInboundSource =
      input.source === undefined || input.source === MessageSource.MOBILE_PUSH;
    if (!senderMatchesBot && !input.externalRequestId && !input.coworker && isInboundSource) {
      return false;
    }
    return undefined;
  }

  /**
   * 规范化企业级回调数据
   * 补充可能缺失的字段，确保数据完整性
   * @param body 原始企业级回调数据
   * @returns 规范化后的企业级回调数据
   */
  private normalizeEnterpriseCallback(body: EnterpriseMessageCallbackInput): InboundMessage {
    const isSelf = this.resolveIsSelf({
      isSelf: body.isSelf,
      imBotId: body.imBotId,
      imContactId: body.imContactId,
      source: body.source,
      externalRequestId: body.externalRequestId,
      coworker: body.coworker,
    });
    const normalized = {
      ...body,
      isSelf,
      externalUserId:
        body.customerExternalUserId ?? (isSelf === false ? body.externalUserId : undefined),
      source: body.source,
      _sourceInferred: body.source == null,
    } as InboundMessage;
    // 企业回调不能覆盖内部路由或服务端接收时间，小组路由只由包装格式转换得到。
    delete normalized._apiType;
    delete normalized._receivedAtMs;

    // 补充缺失的 source 字段
    // 企业级回调可能不包含 source 字段，需要根据 isSelf 推断
    if (normalized.source === undefined || normalized.source === null) {
      normalized.source = this.inferSourceFromEnterpriseCallback(normalized);
      this.logger.debug(
        `企业级回调：补充缺失的 source 字段为 ${normalized.source} (messageId=${normalized.messageId})`,
      );
    } else {
      this.logger.debug(
        `企业级回调：source=${normalized.source} (messageId=${normalized.messageId})`,
      );
    }

    return normalized;
  }

  /**
   * 从企业级回调推断消息来源
   * @param callback 企业级回调数据
   * @returns 推断的消息来源
   *
   * 推断规则：
   * - isSelf === true → AGGREGATED_CHAT_MANUAL（手动发送，避免循环回复）
   * - isSelf === false/undefined → MOBILE_PUSH（用户真实发送，触发 AI 回复）
   */
  private inferSourceFromEnterpriseCallback(callback: InboundMessage): MessageSource {
    if (callback.isSelf === true) {
      this.logger.debug(
        `推断企业级消息来源: isSelf=true → AGGREGATED_CHAT_MANUAL (messageId=${callback.messageId})`,
      );
      return MessageSource.AGGREGATED_CHAT_MANUAL;
    }

    this.logger.debug(
      `推断企业级消息来源: isSelf=${callback.isSelf} → MOBILE_PUSH (messageId=${callback.messageId})`,
    );
    return MessageSource.MOBILE_PUSH;
  }

  /**
   * 从小组级回调推断消息来源
   * @param groupCallback 小组级回调数据
   * @returns 推断的消息来源
   *
   * 说明：
   * - 小组级没有 source 字段，需要根据其他字段推断
   * - 主要依据 isSelf 字段判断是否为自己发送的消息
   *
   * 推断规则：
   * - isSelf === true → AGGREGATED_CHAT_MANUAL（手动发送，避免循环回复）
   * - isSelf === false/undefined → MOBILE_PUSH（用户真实发送，触发 AI 回复）
   */
  private inferSourceFromGroupCallback(groupCallback: GroupMessageCallbackInput): MessageSource {
    // 1. 自己发的消息 → 手动发送（不触发 AI 回复）
    if (groupCallback.isSelf === true) {
      this.logger.debug(
        `推断消息来源: isSelf=true → AGGREGATED_CHAT_MANUAL (messageId=${groupCallback.messageId})`,
      );
      return MessageSource.AGGREGATED_CHAT_MANUAL;
    }

    // 2. 默认：用户发的消息 → 手机推送（触发 AI 回复）
    this.logger.debug(
      `推断消息来源: isSelf=${groupCallback.isSelf} → MOBILE_PUSH (messageId=${groupCallback.messageId})`,
    );
    return MessageSource.MOBILE_PUSH;
  }

  private parseOrThrow<T>(schema: z.ZodSchema<T>, body: unknown, callbackType: WecomApiType): T {
    const parsed = schema.safeParse(body);
    if (parsed.success) {
      return parsed.data;
    }

    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join('.') || '<root>',
      message: issue.message,
    }));

    this.logger.warn(
      `回调 schema 校验失败: type=${callbackType}, issues=${JSON.stringify(issues)}`,
    );

    throw new HttpException(
      {
        code: 'INVALID_MESSAGE_CALLBACK',
        message: 'Invalid message callback payload',
        details: {
          callbackType,
          issues,
        },
      },
      HttpStatus.BAD_REQUEST,
    );
  }
}
