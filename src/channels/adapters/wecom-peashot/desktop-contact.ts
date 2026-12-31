import { z } from 'zod';
import {
  ReplyDeferredError,
  type ReplyTurn,
  type ReplyTurnScope,
} from '@biz/reply-execution/reply-execution.types';
import {
  ContactType,
  MessageType,
  type InboundMessage,
} from '@channels/gateway/contracts/inbound-message';
import { businessTenant } from '@infra/supabase/business-tenant';
import { VERIFIED_HOSTING_ROUTE, STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import { WECOM_API_TYPE } from '@shared-types/wecom-api.types';
import { customerAvatar, type Avatar } from './avatar';

export class ArchiveNotCurrentError extends Error {}

export const desktopId = z
  .string()
  .min(1)
  .max(192)
  .regex(/^[a-zA-Z0-9_.:@-]+$/);
// 官方 msgid 可能带 Base64 填充，不复用业务路由 ID 的字符约束。
const archiveId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
const scopeSchema = z.strictObject({
  deviceId: desktopId,
  tenantId: desktopId,
  connectionId: desktopId.refine((s) => s !== STRIDE_PRIMARY_CONNECTION),
  corpId: desktopId.refine((s) => !['default', 'group_callback_org'].includes(s)),
  imBotId: desktopId,
});
const grantSchema = scopeSchema.extend({ employeeUserId: desktopId });
const registerSchema = scopeSchema.extend({
  type: z.literal('device.register'),
  version: z.literal(3),
  mode: z.literal('observe'),
  sessionId: z.uuid(),
});
const contactSchema = z.strictObject({
  chatId: desktopId,
  imContactId: desktopId,
  externalUserId: desktopId,
});
export const desktopText = z
  .string()
  .min(1)
  .max(4096)
  .refine((t) => !!t.trim() && !t.includes('\0'));
const payload = z.object({
  text: desktopText,
  pureText: desktopText.optional(),
  mention: z.array(z.string()).max(0).optional(),
  quoteMessage: z.never().optional(),
});
export const customerSchema = z.object({
  external_contact: z.object({
    external_userid: desktopId,
    type: z.union([z.literal(1), z.literal(2)]).optional(),
    name: z
      .string()
      .min(1)
      .max(256)
      .refine((n) => n === n.trim() && !n.includes('\0')),
    avatar: z.url({ protocol: /^https?$/ }),
  }),
  follow_user: z
    .array(
      z.object({
        userid: desktopId,
        remark: z
          .string()
          .max(256)
          .refine((r) => !r.includes('\0'))
          .optional(),
      }),
    )
    .min(1),
});
export const archiveKinds = {
  TEXT: 'text',
  IMAGE: 'image',
  VOICE: 'voice',
  FILE: 'file',
  LOCATION: 'location',
  EMOTION: 'emotion',
  MINI_PROGRAM: 'weapp',
} as const;
const labels = {
  image: '[图片]',
  voice: '[语音]',
  file: '[文件]',
  location: '[位置]',
  emotion: '[表情]',
  weapp: '[小程序]',
} as const;
const archiveSchema = z
  .array(
    z
      .object({
        msgid: archiveId,
        action: z.literal('send'),
        from: desktopId,
        tolist: z.tuple([desktopId]),
        roomid: z.literal(''),
        msgtime: z.int().positive(),
        msgtype: z.enum(archiveKinds),
        text: z.object({ content: desktopText }).optional(),
      })
      .refine((r) => (r.msgtype === 'text' ? !!r.text : !r.text))
      .transform((r) => ({
        ...r,
        text: r.msgtype === 'text' ? r.text : { content: labels[r.msgtype] },
      })),
  )
  .min(1)
  .max(6);

type Scope = z.infer<typeof scopeSchema>;
export type DesktopGrant = z.infer<typeof grantSchema>;
export const contactQuerySchema = grantSchema.extend(contactSchema.shape);
export type ContactQuery = Readonly<z.infer<typeof contactQuerySchema>>;
type Contact = z.infer<typeof contactSchema>;
type Turn = ReplyTurnScope & Pick<ReplyTurn, 'inputIds'>;
export interface ContactEvidenceReader {
  // 在服务端同一企业与成员权限内读取，返回原始连续末尾，禁止跳过撤回、媒体等行凑数。
  customer(
    query: ContactQuery,
  ): Promise<{ detail: unknown; avatarUrl: string; avatarBytes: Buffer }>;
  tail(query: ContactQuery, limit: 5 | 6): Promise<unknown>;
}
type RecentMessage = { isSelf: boolean; text: string; kind?: keyof typeof labels };
export type DesktopTarget = Scope &
  Contact & { contactName: string; avatar: Avatar; recentMessages: RecentMessage[] };
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new ReplyDeferredError('desktop_identity_unverified');
}

export function verifiedArchiveTail(
  query: ContactQuery,
  raw: unknown,
): z.infer<typeof archiveSchema> {
  const tail = archiveSchema.safeParse(raw);
  requireMatch(tail.success);
  const rows = tail.data;
  requireMatch(new Set(rows.map((r) => r.msgid)).size === rows.length);
  for (const [i, row] of rows.entries()) {
    const isSelf = row.from === query.employeeUserId;
    requireMatch(
      (!i || row.msgtime >= rows[i - 1].msgtime) &&
        (isSelf || row.from === query.externalUserId) &&
        row.tolist[0] === (isSelf ? query.externalUserId : query.employeeUserId),
    );
  }
  return rows;
}

// 企微官方会话存档必须保留原始 msgid，不能将第三方托管 ID 当作官方 ID。
function verifyTurn(grant: DesktopGrant, turn: Turn, message: InboundMessage) {
  const route = message[VERIFIED_HOSTING_ROUTE];
  requireMatch(
    businessTenant() === grant.tenantId &&
      route?.connectionId === grant.connectionId &&
      !route.observedGroupId &&
      message.connectionId === grant.connectionId,
  );
  requireMatch(
    turn.corpId === grant.corpId &&
      turn.accountId === grant.imBotId &&
      message.orgId === grant.corpId &&
      message.imBotId === grant.imBotId &&
      turn.chatId === message.chatId &&
      archiveId.safeParse(message.messageId).success &&
      turn.inputIds.at(-1) === message.messageId,
  );
  requireMatch(
    message._apiType !== WECOM_API_TYPE.GROUP &&
      !message.imRoomId &&
      !message.roomWecomChatId &&
      !message.roomName &&
      !message.coworker &&
      message.isSelf === false &&
      (message.contactType === ContactType.PERSONAL_WECHAT ||
        message.contactType === ContactType.ENTERPRISE_WECHAT) &&
      MessageType[message.messageType] in archiveKinds,
  );
  const target = contactSchema.safeParse({
    chatId: message.chatId,
    imContactId: message.imContactId,
    externalUserId: message.externalUserId,
  });
  requireMatch(target.success);
  const kind = archiveKinds[MessageType[message.messageType] as keyof typeof archiveKinds];
  let text: string;
  if (kind === 'text') {
    const body = payload.safeParse(message.payload);
    requireMatch(
      body.success && (body.data.pureText === undefined || body.data.pureText === body.data.text),
    );
    text = body.data.text;
  } else {
    requireMatch(message.archive?.msgid && !message.archive.blocker);
    text = labels[kind];
  }
  return {
    target: target.data,
    kind,
    text,
    msgid: message.archive?.msgid ?? message.messageId,
  };
}

export type CachedCustomer = {
  key: string;
  contactName: string;
  avatar: Avatar;
};

// 每次派发使用新资料和最后一段存档，不保留联系人映射或跨任务授权。
export class DesktopContactSession {
  private readonly grant: DesktopGrant;
  private readonly scope: Scope;
  private readonly sessionId: string;
  private closed = false;
  constructor(
    grant: DesktopGrant,
    registration: unknown,
    private readonly reader: ContactEvidenceReader,
  ) {
    const auth = grantSchema.safeParse(grant);
    const frame = registerSchema.safeParse(registration);
    requireMatch(auth.success && frame.success);
    for (const k of scopeSchema.keyof().options) requireMatch(auth.data[k] === frame.data[k]);
    this.grant = auth.data;
    const { employeeUserId: _, ...scope } = auth.data;
    this.scope = scope;
    this.sessionId = frame.data.sessionId;
  }
  ready(): Scope & { type: 'device.ready'; version: 3; sessionId: string } {
    requireMatch(!this.closed);
    return { type: 'device.ready', version: 3, sessionId: this.sessionId, ...this.scope };
  }
  close(): void {
    this.closed = true;
  }
  async resolve(
    turn: Turn,
    message: InboundMessage,
    previous: readonly string[] = [],
    customerCache?: { value?: CachedCustomer },
  ): Promise<DesktopTarget> {
    requireMatch(!this.closed);
    const { target, kind, text, msgid } = verifyTurn(this.grant, turn, message);
    const query = Object.freeze({ ...this.grant, ...target });
    try {
      const cacheKey = `${query.employeeUserId}:${target.externalUserId}`;
      let contactName: string;
      let avatar: Avatar;
      if (customerCache?.value && customerCache.value.key === cacheKey) {
        contactName = customerCache.value.contactName;
        avatar = customerCache.value.avatar;
      } else {
        const { detail, avatarUrl, avatarBytes } = await this.reader.customer(query);
        const info = customerSchema.safeParse(detail);
        const follow = info.success
          ? info.data.follow_user.find((u) => u.userid === query.employeeUserId)
          : undefined;
        requireMatch(
          info.success &&
            follow &&
            info.data.external_contact.external_userid === target.externalUserId &&
            query.employeeUserId !== target.externalUserId &&
            info.data.external_contact.avatar === avatarUrl,
        );
        avatar = await customerAvatar(avatarBytes);
        contactName = follow.remark?.trim() || info.data.external_contact.name;
        if (customerCache) customerCache.value = { key: cacheKey, contactName, avatar };
      }
      requireMatch(!this.closed);
      const rows = verifiedArchiveTail(
        query,
        await this.reader.tail(query, previous.length === 5 ? 6 : 5),
      );
      requireMatch(!this.closed);
      const anchor = rows.map((row) => row.from).lastIndexOf(target.externalUserId);
      const last = rows[anchor];
      const archived = rows.slice(anchor + 1);
      requireMatch(
        archived.length <= previous.length &&
          archived.every((row, i) => row.msgtype === 'text' && row.text.content === previous[i]),
      );
      requireMatch(
        last?.msgid === msgid &&
          last.msgtype === kind &&
          last.from === target.externalUserId &&
          last.text.content === text,
      );
      const recentMessages: RecentMessage[] = rows.map((row) => ({
        isSelf: row.from === query.employeeUserId,
        text: row.text.content,
        ...(row.msgtype !== 'text' && { kind: row.msgtype }),
      }));
      for (const body of previous.slice(archived.length))
        recentMessages.push({ isSelf: true, text: body });
      const current = verifyTurn(this.grant, turn, message);
      requireMatch(
        current.msgid === msgid &&
          current.text === text &&
          current.kind === kind &&
          contactSchema.keyof().options.every((k) => target[k] === current.target[k]),
      );
      return {
        ...this.scope,
        ...target,
        contactName,
        avatar,
        recentMessages: recentMessages.slice(-Math.max(5, previous.length + 1)),
      };
    } catch (error) {
      if (error instanceof ArchiveNotCurrentError) throw error;
      throw new ReplyDeferredError('desktop_identity_unverified');
    }
  }
}
