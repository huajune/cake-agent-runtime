import { createHash } from 'node:crypto';
import { VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';
import { archiveMessageId } from '../../gateway/utils/archive-message-id.util';
import { type WecomAccount, type WecomCorp, wecomId } from '@/types/wecom-channel';
import {
  ContactType,
  MessageSource,
  MessageType,
  type InboundMessage,
} from '../../gateway/contracts/inbound-message';
import type { ArchiveRow } from './archive-source';
import { customerSchema, type ContactQuery } from './desktop-contact';
import { NOT_EXTERNAL_CONTACT } from './official-api';

const identity = (...ids: string[]) =>
  createHash('sha256').update(JSON.stringify(ids)).digest('hex');
function archivePair(r: ArchiveRow): 'switch' | 'group' | [string, string] {
  if (r.action === 'switch') {
    if (
      !r.user ||
      !(r.time > 0) ||
      r.from != null ||
      r.tolist != null ||
      r.roomid != null ||
      r.msgtype != null ||
      r.msgtime != null ||
      r.text
    )
      throw new Error('archive_invalid_switch');
    return 'switch';
  }
  if (!(r.action === 'send' && r.msgtype) && !(r.action === 'recall' && r.msgtype === 'revoke'))
    throw new Error('archive_unknown_event');
  // v4 音频通话和共享文档示例省略 roomid。只接收明确的双方，仍作为 blocker。
  const voice =
    r.roomid === undefined &&
    (r.msgtype === 'meeting_voice_call' || r.msgtype === 'voip_doc_share');
  if (!r.from || !(r.msgtime > 0) || (!voice && typeof r.roomid !== 'string'))
    throw new Error('archive_invalid_pair');
  if (r.roomid) return 'group';
  if (r.tolist?.length !== 1 || !r.tolist[0] || r.from === r.tolist[0])
    throw new Error('archive_invalid_pair');
  return [wecomId.parse(r.from), wecomId.parse(r.tolist[0])];
}

export function classify(
  c: WecomCorp,
  accounts: WecomAccount[],
  r: ArchiveRow,
  excluded: ReadonlySet<string>,
  employees: ReadonlySet<string> = new Set(),
) {
  // 新增消息类型在存档中保留原类型，但不能用作发送目标核验证据。
  const ends = archivePair(r);
  if (!Array.isArray(ends)) return ends;
  const directory = accounts.filter(
    (a) => a.corpId === c.corpId && ends.includes(a.employeeUserId),
  );
  if (new Set(directory.map((a) => a.employeeUserId)).size !== directory.length)
    throw new Error('archive_owner_unverified');
  const staff = ends.filter(
    (id) => employees.has(id) || excluded.has(id) || directory.some((a) => a.employeeUserId === id),
  );
  if (staff.length === 2) return 'internal';
  if (!staff.length) throw new Error('archive_owner_unverified');
  const employeeUserId = staff[0];
  // 凭据中明确排除的员工不在本次业务存档授权范围。成员未绑定不等于授权排除。
  if (excluded.has(employeeUserId)) return 'outside';
  // 存档许可名单确认员工身份。未知组织只持有隔离标识，不新建或猜测一个托管账号。
  const a = directory[0] ?? {
    employeeUserId,
    imBotId: 'pending_' + identity(c.corpId, employeeUserId),
    tenantId: null,
    revision: 0,
    groupId: undefined,
  };
  const self = r.from === a.employeeUserId;
  const external = self ? ends[1] : ends[0];
  return { a, self, query: archiveQuery(c, a, external) };
}
function archiveQuery(
  c: Pick<WecomCorp, 'corpId' | 'archiveConnectionId'>,
  a: Pick<WecomAccount, 'employeeUserId' | 'imBotId' | 'tenantId'>,
  external: string,
): ContactQuery {
  const id = identity(a.tenantId, c.corpId, a.imBotId, a.employeeUserId, external);
  const query: ContactQuery = {
    deviceId: 'archive',
    tenantId: a.tenantId,
    corpId: c.corpId,
    employeeUserId: a.employeeUserId,
    connectionId: c.archiveConnectionId,
    imBotId: a.imBotId,
    externalUserId: external,
    chatId: 'wc_' + id,
    imContactId: 'wx_' + identity(c.corpId, external),
  };
  return query;
}
export function identify(c: WecomCorp, accounts: WecomAccount[], r: ArchiveRow) {
  const result = classify(c, accounts, r, new Set());
  return typeof result === 'string' ? undefined : result;
}
export function officialMessage(
  r: ArchiveRow,
  whose: NonNullable<ReturnType<typeof identify>>,
  detail: unknown,
  history: boolean,
): InboundMessage {
  const { a, query: q, self } = whose;
  const profile = detail === NOT_EXTERNAL_CONTACT ? undefined : customerSchema.parse(detail);
  const customer = profile?.external_contact;
  if (
    profile &&
    (!customer.type ||
      customer.external_userid !== q.externalUserId ||
      !profile.follow_user.some((u) => u.userid === a.employeeUserId))
  )
    throw new Error('archive_contact_unverified');
  const { messageType, payload } = officialContent(r);
  // 官方记录不含小组。按消息发生时的连接和账号查历史，当前小组仅用于回复规则。
  const route = { connectionId: q.connectionId };
  return {
    orgId: q.corpId,
    connectionId: q.connectionId,
    [VERIFIED_HOSTING_ROUTE]: route,
    botId: a.imBotId,
    botUserId: a.employeeUserId,
    imBotId: a.imBotId,
    token: '',
    chatId: q.chatId,
    imContactId: q.imContactId,
    externalUserId: q.externalUserId,
    contactName: customer?.name,
    avatar: customer?.avatar,
    messageId: archiveMessageId(q.corpId, r.msgid),
    timestamp: String(r.msgtime),
    isSelf: self,
    source: MessageSource.UNKNOWN,
    contactType: !customer
      ? ContactType.UNKNOWN
      : customer.type === 1
        ? ContactType.PERSONAL_WECHAT
        : ContactType.ENTERPRISE_WECHAT,
    messageType,
    payload,
    archive: {
      corpId: q.corpId,
      employeeUserId: a.employeeUserId,
      msgid: r.msgid,
      seq: r.seq,
      historyOnly: history || !customer,
      blocker: messageType === MessageType.UNKNOWN,
    },
  };
}

export function officialContent(r: ArchiveRow): Pick<InboundMessage, 'messageType' | 'payload'> {
  if (r.action === 'send')
    switch (r.msgtype) {
      case 'text':
        return { messageType: MessageType.TEXT, payload: { text: r.text?.content ?? '' } };
      case 'image':
        return {
          messageType: MessageType.IMAGE,
          payload: { sdkFileId: r.image?.sdkfileid, size: r.image?.filesize },
        };
      case 'emotion':
        return {
          messageType: MessageType.EMOTION,
          payload: {
            sdkFileId: r.emotion?.sdkfileid,
            width: r.emotion?.width,
            height: r.emotion?.height,
            size: r.emotion?.imagesize,
          },
        };
      case 'voice':
        return {
          messageType: MessageType.VOICE,
          payload: {
            sdkFileId: r.voice?.sdkfileid,
            duration: r.voice?.play_length,
            text: r.voice?.text ?? r.voice?.recognition,
            size: r.voice?.voice_size,
          },
        };
      case 'file':
        return {
          messageType: MessageType.FILE,
          payload: { sdkFileId: r.file?.sdkfileid, name: r.file?.filename, size: r.file?.filesize },
        };
      case 'location':
        return {
          messageType: MessageType.LOCATION,
          payload: r.location
            ? {
                name: r.location.title ?? '',
                address: r.location.address ?? '',
                latitude: String(r.location.latitude),
                longitude: String(r.location.longitude),
              }
            : {},
        };
      case 'weapp':
        return {
          messageType: MessageType.MINI_PROGRAM,
          payload: {
            title: r.weapp?.title ?? r.weapp?.displayname,
            description: r.weapp?.description,
            appId: r.weapp?.appid,
            username: r.weapp?.username,
          },
        };
    }
  return {
    messageType: MessageType.UNKNOWN,
    payload: { action: r.action, kind: r.msgtype, revokedId: r.revoke?.pre_msgid },
  };
}
