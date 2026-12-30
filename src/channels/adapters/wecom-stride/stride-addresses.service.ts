import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { ApiConfigService } from '@infra/config/api-config.service';
import { SupabaseService } from '@infra/supabase/supabase.service';
import { fetchWithTimeout } from '@infra/utils/fetch-timeout.util';
import type { StrideSender } from '@biz/hosting-config/services/stride-senders.service';
import { StrideAddresses } from '@channels/gateway/contracts/channel-capabilities';
import { WECOM_API_TYPE, type WecomApiType } from '@/types/wecom-api.types';
import { GroupRouteCredentialsService } from './credentials/group-route-credentials.service';

const id = z.string().trim().min(1).max(512);
const result = z.object({ errcode: z.literal(0) });
@Injectable()
export class StrideAddressService extends StrideAddresses {
  constructor(
    private readonly api: ApiConfigService,
    private readonly config: ConfigService,
    private readonly db: SupabaseService,
    private readonly directory: GroupRouteCredentialsService,
  ) {
    super();
  }
  private async lookup(endpoint: string, params: Record<string, string>) {
    const url = new URL(
      this.api.buildApiUrl(endpoint, endpoint === '/getChatId' ? 'enterprise-v2' : 'enterprise-v1'),
    );
    url.searchParams.set('token', this.config.getOrThrow<string>('STRIDE_ENTERPRISE_TOKEN'));
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, id.parse(v));
    const response = await fetchWithTimeout(url.toString(), {
      method: 'GET',
      redirect: 'error',
      timeoutMs: 4000,
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error('stride_lookup_unavailable');
    return response.json();
  }
  async external(imBotId: string, wxid: string) {
    try {
      return result
        .extend({ externalUserId: id })
        .parse(await this.lookup('/customer/wxid_to_externalUserId', { imBotId, wxid }))
        .externalUserId;
    } catch {
      return undefined;
    }
  }
  async target(
    sender: StrideSender,
    chatId: string,
    contact: string,
    external: string,
    api: WecomApiType,
  ) {
    try {
      const {
        tenantId,
        imBotId: bot,
        platformId: imBotId,
        employeeUserId: botUserId,
        groupId,
        corpId,
      } = sender;
      if (!chatId || !contact || !external) return;
      if (
        sender.revision &&
        !(await this.directory.verifyOwnership(imBotId, corpId, groupId, botUserId))
      )
        return;
      const db = this.db.getSupabaseClient();
      const identity = await db
        .rpc('wecom_conversation', {
          p_tenant: tenantId,
          p_bot: bot,
          p_external: external,
          p_chat: chatId,
          p_contact: contact,
          p_is_stride: true,
        })
        .abortSignal(AbortSignal.timeout(3000));
      if (
        identity.error ||
        identity.data?.chatId !== chatId ||
        identity.data?.imContactId !== contact
      )
        return;
      const { data, error } = await db
        .from('chat_messages')
        .select('stride_chat_id,stride_im_contact_id')
        .eq('tenant_id', tenantId)
        .eq('im_bot_id', bot)
        .eq('chat_id', chatId)
        .eq('im_contact_id', contact)
        .eq('external_user_id', external)
        .eq('role', 'user')
        .eq('is_self', false)
        .eq('is_room', false)
        .eq('hosting_connection_id', 'stride-primary')
        .order('timestamp', { ascending: false })
        .limit(1)
        .abortSignal(AbortSignal.timeout(3000))
        .maybeSingle();
      if (error) return;
      if (api === WECOM_API_TYPE.GROUP) {
        const native =
          data?.stride_chat_id ||
          result
            .extend({ chatId: id })
            .parse(await this.lookup('/getChatId', { botUserId, externalUserId: external })).chatId;
        return { imBotId, chatId: id.parse(native) };
      }
      const wxid =
        data?.stride_im_contact_id ||
        result.extend({ wxid: id }).parse(
          await this.lookup('/customer/externalUserId_to_wxid', {
            imBotId,
            externalUserId: external,
          }),
        ).wxid;
      if (!data?.stride_im_contact_id && (await this.external(imBotId, wxid)) !== external) return;
      return { imBotId, imContactId: id.parse(wxid) };
    } catch {
      return undefined;
    }
  }
}
