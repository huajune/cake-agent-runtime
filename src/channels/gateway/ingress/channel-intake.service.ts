import { archiveMessageId } from '../utils/archive-message-id.util';
import { FilterReason, isHistoryOnlyReason } from '@enums/message-filter.enum';
import { MessageFilterService, type FilterResult } from '../session/filter.service';
import type { ChatMessageInput } from '@biz/message/types/message.types';
import { StrideAddresses, StrideOwnership } from '../contracts/channel-capabilities';
import { WECOM_API_TYPE } from '@/types/wecom-api.types';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { STRIDE_PRIMARY_CONNECTION, VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';
import { deliveryFor, WECOM_CHANNEL, type WecomDirectory } from '@/types/wecom-channel';
import { BusinessTenantResolver, runForTenant } from '@infra/supabase/business-tenant';
import { ChatSessionService } from '@biz/message/services/chat-session.service';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { MessageParser } from '../utils/message-parser.util';
import { replyMessageTypes } from '../session/filter-rules/message-filter.rules';
import { ContactType, type InboundMessage } from '../contracts/inbound-message';
import { MessageRuntimeConfigService } from '../runtime/message-runtime-config.service';

const id = z.string().trim().min(1).max(512);
const envelope = z.object({
  messageId: id,
  imBotId: id,
  chatId: id,
  timestamp: z.coerce.number().int().positive().max(8640000000000000),
  isSelf: z.boolean().optional(),
  messageType: z.int(),
  payload: z.record(z.string(), z.unknown()),
});

export type ReceiptObserver = (inserted: boolean) => void;

export function canReply(d: WecomDirectory, m: InboundMessage, tenant: string): boolean {
  return (
    m.isSelf === false &&
    m.contactType === ContactType.PERSONAL_WECHAT &&
    replyMessageTypes.includes(m.messageType) &&
    !m.archive?.blocker &&
    canHandle(d, m, tenant)
  );
}

export function canHandle(d: WecomDirectory, m: InboundMessage, tenant: string): boolean {
  const account = d.accounts.find((x) => x.imBotId === m.imBotId);
  if (!account || !tenant || m.isSelf === undefined) return false;
  if (m.strideTarget && m.strideTarget.imBotId !== (account.strideBotId ?? account.imBotId))
    return false;
  const age = Date.now() - Number(m.timestamp);
  if (!Number.isFinite(age) || age > 300000 || age < -30000 || m.archive?.historyOnly) return false;
  try {
    const route = deliveryFor(d, m.imBotId, tenant);
    if (
      !route ||
      route.connectionId !== m.connectionId ||
      Number(m.timestamp) < Date.parse(account.effectiveAt)
    )
      return false;
    if (
      m.acceptedScope &&
      (m.acceptedScope.tenantId !== tenant ||
        route.revision !== m.acceptedScope.revision ||
        route.corpRevision !== m.acceptedScope.corpRevision)
    )
      return false;
    return (route.channel === WECOM_CHANNEL.PEASHOT) === !!m.archive;
  } catch {
    return false;
  }
}

@Injectable()
export class ChannelIntakeService {
  constructor(
    private readonly config: WecomDirectoryService,
    private readonly tenants: BusinessTenantResolver,
    private readonly history: ChatSessionService,
    private readonly runtime: MessageRuntimeConfigService,
    private readonly filters: MessageFilterService,
    private readonly addresses?: StrideAddresses,
    private readonly stride?: StrideOwnership,
  ) {}
  async receive(
    m: InboundMessage,
    next: (checked?: FilterResult, beginStore?: () => Promise<unknown>) => Promise<void>,
    snapshotAvailable = true,
    observe?: ReceiptObserver,
  ): Promise<void> {
    const route = m[VERIFIED_HOSTING_ROUTE];
    if (!route || route.connectionId !== m.connectionId || !envelope.safeParse(m).success)
      throw new ServiceUnavailableException('untrusted_inbound');
    const resolveTenant = () =>
      this.tenants.resolve([
        {
          connectionId: route.connectionId,
          botId: m.imBotId,
          messageId: m.messageId,
          at: Number(m.timestamp),
          groupId: route.groupId,
        },
      ]);
    // 存档已带内部账号，可并行核对目录和事件归属。Stride 要先将平台号映射到内部账号。
    const [d, archiveTenants] = await Promise.all([
      this.config.read(),
      m.archive ? resolveTenant() : undefined,
    ]);
    const platformId = m.imBotId;
    const matches = d.accounts.filter(
      (x) => x.imBotId === platformId || (!m.archive && x.strideBotId === platformId),
    );
    if (matches.length > 1) throw new ServiceUnavailableException('ambiguous_sender');
    const a = matches[0];
    // Stride 非选定渠道的回调只参与原请求对账，官方外部单聊始终入档。
    if (
      a &&
      !m.archive &&
      (a.channel !== WECOM_CHANNEL.STRIDE ||
        (route.groupId && route.groupId !== a.groupId) ||
        (route.observedGroupId && route.observedGroupId !== a.groupId))
    )
      return;
    if (a && !m.archive) {
      if (platformId !== (a.strideBotId ?? a.imBotId))
        throw new ServiceUnavailableException('invalid_stride_bot');
      m.imBotId = a.imBotId;
      m.botUserId = a.employeeUserId;
    }
    const [tenant] = archiveTenants ?? (await resolveTenant());

    const c = d.corps.find((x) => x.corpId === (m.archive?.corpId ?? a?.corpId));
    if (a && !m.archive && m.orgId !== 'group_callback_org' && m.orgId !== a.corpId) {
      if (
        !(await this.stride?.verifyOwnership(
          platformId,
          a.corpId,
          route.groupId ?? a.groupId,
          a.employeeUserId,
        ))
      )
        throw new ServiceUnavailableException('invalid_stride_corp');
      m.memoryCorpId = m.orgId;
      m.orgId = a.corpId;
    }
    if (a && !m.archive && m.orgId === 'group_callback_org') {
      if (route.verifiedCorpId !== a.corpId)
        throw new ServiceUnavailableException('invalid_stride_corp');
      m.orgId = route.verifiedCorpId;
    }
    if (
      (a && tenant && a.tenantId !== tenant) ||
      (m.archive
        ? !c?.credentialRef ||
          m.orgId !== c.corpId ||
          route.connectionId !== c.archiveConnectionId ||
          (a && (a.corpId !== c.corpId || a.employeeUserId !== m.archive.employeeUserId))
        : route.connectionId !== STRIDE_PRIMARY_CONNECTION)
    )
      throw new ServiceUnavailableException('invalid_inbound_binding');
    if (m.isSelf === undefined && (a || m.externalRequestId))
      throw new ServiceUnavailableException('unverified_sender_direction');
    if (!m.archive && (a || m.isSelf !== undefined)) {
      m.strideTarget = {
        imBotId: platformId,
        chatId: m.chatId,
        ...(m.isSelf === false && m.imContactId && { imContactId: m.imContactId }),
      };
      if (a && !m.externalUserId && m.strideTarget.imContactId)
        m.externalUserId = await this.addresses?.external(platformId, m.strideTarget.imContactId);
    }
    // 双源共用上游消息锁，取锁后才读取存档和会话，避免用锁外的空身份另存一条。
    await this.history.withInboundLock(m.archive?.msgid ?? m.messageId, async () => {
      let identityPending = !tenant || !a;
      let freshArchiveIdentity = false;
      if (a && tenant) {
        if (!m.archive && !m.externalUserId && a.archiveVerified) {
          m.externalUserId = await this.history.archivedExternalUserId(
            tenant,
            m.imBotId,
            m.isSelf ? 'assistant' : 'user',
            archiveMessageId(a.corpId, m.messageId),
            m.messageId,
          );
        }
        const original = m.chatId;
        const pair =
          !m.isSelf && !m.externalUserId && (m.archive || !m.strideTarget?.imContactId)
            ? null
            : await this.history
                .conversation(
                  tenant,
                  m.imBotId,
                  m.externalUserId || null,
                  m.chatId,
                  m.isSelf && !m.archive ? undefined : m.imContactId,
                  !m.archive,
                )
                .catch(() => null);
        freshArchiveIdentity = Boolean(m.archive && pair && pair.chatId === original);
        if (pair) {
          m.chatId = pair.chatId;
          m.imContactId = pair.imContactId;
          m.memoryCorpId = pair.memoryCorpId ?? m.memoryCorpId ?? a.corpId;
          m.externalUserId = pair.externalUserId ?? m.externalUserId;
        } else {
          identityPending = true;
          m.chatId =
            'pending_' +
            createHash('sha256')
              .update(JSON.stringify([tenant, m.imBotId, original, m.messageId]))
              .digest('hex');
          m.imContactId = undefined;
        }
      }
      // 把收到消息时的状态与行一起保存。中断重放时，即使重新启用托管也不能追发旧信。
      const corpRevision = m.archive ? c.revision : 0;
      const aiAtReceipt = snapshotAvailable && this.runtime.isAiReplyEnabled();
      const version = [
        a?.revision ?? 0,
        corpRevision,
        Number(aiAtReceipt),
        Number(!!a?.memberActive),
        Number(!!a?.strideVerified),
      ].join('/');
      const queueKey = createHash('sha256')
        .update(JSON.stringify([tenant, m.imBotId, m.chatId]))
        .digest('hex');
      m.acceptedScope = {
        tenantId: tenant,
        queueKey: a ? 'channel_' + queueKey : m.chatId,
        revision: a?.revision ?? 0,
        corpRevision: corpRevision,
      };
      await runForTenant(tenant, async () => {
        // 先按生产顺序处置暂停与黑名单。补录、身份待核实和己方消息不触发业务副作用。
        const history =
          identityPending ||
          m.archive?.historyOnly ||
          (m.archive?.blocker && 'action' in m.payload && m.payload.action === 'recall');
        const checked = !m.isSelf && !history ? await this.filters.validate(m) : undefined;
        const content = checked?.content ?? MessageParser.extractContent(m) ?? '';
        if (
          checked &&
          !checked.pass &&
          !m.archive &&
          (checked.reason !== FilterReason.INVALID_SOURCE || !content.trim())
        )
          return;
        const allow =
          !!checked?.pass &&
          !checked.historyOnly &&
          aiAtReceipt &&
          (!!m.archive || m._apiType === WECOM_API_TYPE.GROUP || !!m.strideTarget?.imContactId) &&
          canReply(d, m, tenant);
        const handleSelf = m.isSelf && !history && canHandle(d, m, tenant);
        const reason =
          !m.isSelf && !identityPending && !allow
            ? isHistoryOnlyReason(checked?.reason)
              ? checked.reason
              : FilterReason.ACTION_NOT_PERMITTED
            : undefined;
        m.historyReason = reason;
        const payload = { ...m.payload } as Record<string, unknown>;
        delete payload.externalRequestId;
        delete payload.channelMessageId;
        delete payload.wecomMemoryCorpId;
        if (a && !identityPending && m.memoryCorpId) payload.wecomMemoryCorpId = m.memoryCorpId;
        if (m.archive) {
          payload.archiveCorpId = m.archive.corpId;
          payload.archiveWecomUserId = m.archive.employeeUserId;
          payload.archiveHistoryOnly = m.archive.historyOnly;
          // 官方存档覆盖两种托管渠道。仅在发送时间落在已核实的绑定期内时留存渠道。
          delete payload.archiveHostingChannel;
          if (m.isSelf && !history && a && Number(m.timestamp) >= Date.parse(a.effectiveAt)) {
            payload.archiveHostingChannel = a.channel;
          }
        }
        const message: ChatMessageInput = {
          messageId: m.messageId,
          chatId: m.chatId,
          role: m.isSelf ? 'assistant' : 'user',
          content: content || '[非文本消息 ' + m.messageType + ']',
          historyOnlyReason: reason,
          timestamp: Number(m.timestamp),
          isSelf: !!m.isSelf,
          isRoom: false,
          candidateName: m.contactName,
          managerName: m.botUserId,
          hostingRoute: route,
          imBotId: m.imBotId,
          strideTarget: m.strideTarget,
          identityPending,
          imContactId: m.imContactId,
          externalUserId: m.externalUserId,
          contactType: m.contactType,
          avatar: m.avatar,
          source: m.source,
          messageType: m.messageType,
          payload: {
            ...payload,
            ...(m.externalRequestId
              ? { externalRequestId: m.externalRequestId, channelMessageId: m.messageId }
              : {}),
          },
        };
        const alternate =
          a?.channel === WECOM_CHANNEL.STRIDE && a.archiveVerified
            ? (m.archive?.msgid ?? archiveMessageId(a.corpId, m.messageId))
            : undefined;
        const existing = await this.history.inboundState(
          message,
          m.archive,
          alternate,
          freshArchiveIdentity,
        );
        if (existing?.duplicate) {
          observe?.(false);
          return;
        }
        if (existing?.archiveId) {
          // 官方记录已是唯一历史行。回复输入和图片描述沿用它的主键，己方回执保留平台原消息号。
          if (allow) {
            m.acceptedScope.sourceMessageId = m.messageId;
            m.messageId = existing.archiveId;
          }
          if (allow || handleSelf) await next(checked);
          await this.history.linkStride(message, existing.archiveId);
          return;
        }
        let store: ReturnType<ChatSessionService['receive']>;
        const start = () => {
          if (store) return store;
          const artwork = (m.payload as { artworkUrl?: string }).artworkUrl;
          if (artwork && !m.archive) message.payload.artworkUrl = artwork;
          store = this.history.receive(message, version, allow || !!handleSelf, m.archive);
          // 调度未返回之前也要接住写库异常，随后统一结算。
          void store.catch(() => {});
          return store;
        };
        // 新消息可以边保存边调度。中断后重领必须等待数据库核实旧版本。
        const concurrent = allow && !existing;
        const prepareHistory = !existing && !allow && checked?.pass && !history;
        const dispatched = concurrent
          ? next(checked, start)
          : prepareHistory
            ? next({ ...checked, historyOnly: true, reason })
            : Promise.resolve();
        const [scheduled] = await Promise.allSettled([dispatched]);
        const receipt = await start();
        observe?.(receipt.inserted);
        if (!receipt.claim) return;
        try {
          if (scheduled.status === 'rejected') throw scheduled.reason;
          if (!concurrent && receipt.dispatch) await next(checked);
          else if (existing && !allow && checked?.pass && !history)
            await next({ ...checked, historyOnly: true, reason });
          await this.history.settleInbound(m.messageId, receipt.claim, true, m.historyReason);
        } catch (error) {
          await this.history.settleInbound(m.messageId, receipt.claim, false);
          throw error;
        }
      });
    });
  }
}
