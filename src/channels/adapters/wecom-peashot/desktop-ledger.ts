import { runForTenant } from '@infra/supabase/business-tenant';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { SupabaseService } from '@infra/supabase/supabase.service';
import { VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { actionDigest } from '@biz/action-execution/action-identity';
import {
  deliveryFor,
  observationFor,
  type ChannelDecision,
  type WecomCorp,
  WECOM_CHANNEL,
} from '@/types/wecom-channel';
import {
  ContactType,
  MessageSource,
  MessageType,
  type InboundMessage,
} from '../../gateway/contracts/inbound-message';
import type { TextCommand } from '../../gateway/contracts/channel-adapter';
import { ArchiveSource } from './archive-source';
import { ArchiveCursor } from './archive-cursor';
import {
  ArchiveNotCurrentError,
  archiveKinds,
  type ContactEvidenceReader,
  type DesktopGrant,
} from './desktop-contact';

const rows = z
  .array(
    z.object({
      message_id: z.string(),
      upstream_msgid: z.string(),
      archive_seq: z.string(),
      chat_id: z.string(),
      im_contact_id: z.string(),
      external_user_id: z.string(),
      timestamp: z.string(),
      content: z.string(),
      is_self: z.boolean(),
      contact_type: z.enum(['PERSONAL_WECHAT', 'ENTERPRISE_WECHAT']),
      message_type: z.enum(Object.keys(archiveKinds) as (keyof typeof archiveKinds)[]),
    }),
  )
  .min(1)
  .max(6);
export interface DesktopBinding {
  readonly observeOnly?: boolean;
  readonly userId: string;
  grant: DesktopGrant;
  route: ChannelDecision;
  corp: WecomCorp;
}
@Injectable()
export class DesktopLedger {
  // 同一活跃成员 5 秒内复用 tenant_members 校验，仍每次实时校验托管目录摘要，消除单段 7 次重复查库。
  private readonly memberVerifiedUntil = new Map<string, number>();
  constructor(
    private readonly db: SupabaseService,
    private readonly directory: WecomDirectoryService,
    private readonly cursor: ArchiveCursor,
    private readonly source: ArchiveSource,
  ) {}
  async current(b: DesktopBinding) {
    const memberKey = `${b.route.memberId}:${b.userId}:${b.route.tenantId}`;
    const cached = (this.memberVerifiedUntil.get(memberKey) ?? 0) > Date.now();
    const [d, member] = await Promise.all([
      this.directory.read(),
      cached
        ? Promise.resolve({ error: null, data: { id: b.route.memberId } })
        : this.db
            .getSupabaseClient()
            .from('tenant_members')
            .select('id')
            .eq('id', b.route.memberId)
            .eq('user_id', b.userId)
            .eq('organization', b.route.tenantId)
            .eq('disabled', false)
            .abortSignal(AbortSignal.timeout(3000))
            .maybeSingle(),
    ]);
    if (member.error || !member.data) {
      this.memberVerifiedUntil.delete(memberKey);
      throw new Error('desktop_membership_revoked');
    }
    if (!cached) this.memberVerifiedUntil.set(memberKey, Date.now() + 5_000);
    const route = observationFor(d, b.grant.imBotId, b.grant.tenantId);
    if (
      !route ||
      route.channel !== WECOM_CHANNEL.PEASHOT ||
      actionDigest(route) !== actionDigest(b.route)
    )
      throw new Error('desktop_binding_revoked');
  }
  async heartbeat(b: DesktopBinding, enabled: boolean): Promise<void> {
    if (b.observeOnly) throw new Error('read_only_session');
    b.route.revision = await this.directory.executionHeartbeat(
      b.userId,
      b.grant.imBotId,
      b.route.revision,
      enabled,
    );
  }
  archiveCurrent(b: DesktopBinding): Promise<boolean> {
    return this.cursor.fresh(b.corp.corpId, b.corp.revision);
  }
  async preflight(b: DesktopBinding) {
    const [, d] = await Promise.all([
      this.current(b),
      b.observeOnly ? Promise.resolve(undefined) : this.directory.read(),
    ]);
    if (d) {
      const route = deliveryFor(d, b.grant.imBotId, b.grant.tenantId);
      if (!route || actionDigest(route) !== actionDigest(b.route))
        throw new Error('desktop_binding_revoked');
    }
    if (!(await this.archiveCurrent(b))) throw new ArchiveNotCurrentError('archive_not_current');
  }
  private async tail(b: DesktopBinding, chat: string) {
    await this.preflight(b);
    const { data, error } = await this.db
      .getSupabaseClient()
      .rpc('wecom_archive_tail', {
        p_tenant: b.route.tenantId,
        p_connection: b.route.connectionId,
        p_bot: b.route.imBotId,
        p_chat: chat,
      })
      .abortSignal(AbortSignal.timeout(5000));
    if (error) throw new Error('tail_unavailable');
    const records = rows.parse(data);
    if (
      records.some(
        (m) =>
          m.chat_id !== chat ||
          m.external_user_id !== records[0].external_user_id ||
          m.im_contact_id !== records[0].im_contact_id,
      )
    )
      throw new Error('tail_ambiguous');
    return records;
  }
  async input(b: DesktopBinding, chatId: string): Promise<InboundMessage> {
    const pendingCheck = b.observeOnly
      ? Promise.resolve(undefined)
      : this.db
          .getSupabaseClient()
          .from('agent_action_records')
          .select('action_id')
          .eq('account_id', b.grant.imBotId)
          .eq('kind', 'wecom.reply_segment')
          .eq('mode', 'execute')
          .in('status', ['executing', 'unknown'])
          .not('wecom_permit', 'is', null)
          .limit(1)
          .abortSignal(AbortSignal.timeout(3000))
          .then(({ data, error }) => {
            if (error || data?.length) throw new Error('desktop_receipt_pending');
          });
    const [, records] = await Promise.all([pendingCheck, this.tail(b, chatId)]);
    const r = records.find((row) => !row.is_self);
    const g = b.grant;
    if (!r) throw new Error('last_sender_is_self');
    return {
      [VERIFIED_HOSTING_ROUTE]: { connectionId: g.connectionId },
      connectionId: g.connectionId,
      orgId: g.corpId,
      botId: g.imBotId,
      imBotId: g.imBotId,
      chatId,
      token: '',
      messageId: r.message_id,
      timestamp: String(Date.parse(r.timestamp)),
      isSelf: false,
      source: MessageSource.UNKNOWN,
      imContactId: r.im_contact_id,
      externalUserId: r.external_user_id,
      messageType: MessageType[r.message_type],
      contactType: ContactType[r.contact_type],
      payload: r.message_type === 'TEXT' ? { text: r.content } : {},
      archive: {
        employeeUserId: g.employeeUserId,
        corpId: g.corpId,
        seq: r.archive_seq,
        msgid: r.upstream_msgid,
        historyOnly: false,
      },
    };
  }
  reader(b: DesktopBinding): ContactEvidenceReader {
    return {
      customer: async (q) => {
        await this.preflight(b);
        return (await this.source.api(b.corp, q)).customer();
      },
      tail: async (q, limit) => {
        const [records, since] = await Promise.all([
          this.tail(b, q.chatId),
          typeof this.source.archiveConsentTime === 'function'
            ? this.source.archiveConsentTime(b.corp, q)
            : this.source.api(b.corp, q).then((api) => api.archiveConsentTime()),
        ]);
        return records
          .slice(0, limit)
          .reverse()
          .map((m) => {
            if (
              Date.parse(m.timestamp) < since ||
              q.externalUserId !== m.external_user_id ||
              q.imContactId !== m.im_contact_id
            )
              throw new Error('contact_changed');
            return {
              msgid: m.upstream_msgid,
              action: 'send',
              msgtime: Date.parse(m.timestamp),
              roomid: '',
              msgtype: archiveKinds[m.message_type],
              ...(m.message_type === 'TEXT' && { text: { content: m.content } }),
              from: m.is_self ? q.employeeUserId : q.externalUserId,
              tolist: [m.is_self ? q.externalUserId : q.employeeUserId],
            };
          });
      },
    };
  }
  async permit(
    b: DesktopBinding,
    command: TextCommand,
    session: string,
    permit: string,
    until: string,
  ) {
    if (b.observeOnly) throw new Error('read_only_session');
    const { turn, actionId, dispatchAttemptId, recheck } = command.attempt;
    const [, allowed] = await Promise.all([
      this.preflight(b),
      runForTenant(b.route.tenantId, recheck),
    ]);
    if (!allowed) throw new Error('permission_revoked');
    const { data, error } = await this.db
      .getSupabaseClient()
      .rpc('wecom_issue_permit', {
        p: {
          route: b.route,
          userId: b.userId,
          corpId: turn.corpId,
          turn: turn.logicalTurnId,
          owner: turn.owner,
          fence: turn.fence,
          action: actionId,
          attempt: dispatchAttemptId,
          request: command.externalRequestId,
          session,
          permit,
          until,
        },
      })
      .abortSignal(AbortSignal.timeout(3000));
    if (error || data !== true) throw new Error('permit_refused');
  }
  async note(
    b: DesktopBinding,
    command: TextCommand,
    session: string,
    outcome: string,
    draftTouched: boolean | null,
    permit?: string,
  ) {
    if (outcome === 'ui_observed') {
      if (!permit || !draftTouched || b.observeOnly) throw new Error('invalid_permit');
      const { data, error } = await this.db
        .getSupabaseClient()
        .rpc('wecom_observe_reply', {
          p: {
            route: b.route,
            session,
            permit,
            action: command.attempt.actionId,
            attempt: command.attempt.dispatchAttemptId,
            request: command.externalRequestId,
            turn: command.attempt.turn.logicalTurnId,
          },
        })
        .abortSignal(AbortSignal.timeout(3000));
      if (error || data !== true) throw new Error('desktop_receipt_unconfirmed');
      return;
    }
    const { error, data } = await this.db
      .getSupabaseClient()
      .from('agent_action_records')
      .update({
        wecom_desktop_evidence: { session, outcome, draftTouched, at: new Date().toISOString() },
      })
      .eq('corp_id', b.route.corpId)
      .eq('action_id', command.attempt.actionId)
      .eq('dispatch_attempt_id', command.attempt.dispatchAttemptId)
      .eq('request_id', command.externalRequestId)
      .is('wecom_receipt_id', null)
      .is('wecom_desktop_evidence', null)
      .select('action_id')
      .maybeSingle();
    if (error || !data) throw new Error('desktop_evidence_unconfirmed');
  }
}
