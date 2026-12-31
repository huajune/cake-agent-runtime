import { z } from 'zod';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SupabaseService } from '@infra/supabase/supabase.service';
import {
  wecomId,
  directorySchema,
  type WecomDirectory,
  WECOM_CHANNEL,
} from '@/types/wecom-channel';

/** 路由必须回源。配置异常不能解释成“未迁移”。 */
@Injectable()
export class WecomDirectoryService {
  constructor(private readonly supabase: SupabaseService) {}
  private db() {
    const db = this.supabase.getSupabaseClient();
    if (!db) throw new ServiceUnavailableException('企微账号配置不可用');
    return db;
  }
  private inflightRead?: Promise<WecomDirectory>;
  read(): Promise<WecomDirectory> {
    // 只共享尚未返回的 RPC。包括失败在内，下一次检查都重新读取路由。
    return (this.inflightRead ??= this.fetchDirectory().finally(() => {
      this.inflightRead = undefined;
    }));
  }
  private async fetchDirectory(): Promise<WecomDirectory> {
    const { data, error } = await this.db()
      .rpc('wecom_channel_directory')
      .abortSignal(AbortSignal.timeout(5000));
    const parsed = directorySchema.safeParse(data);
    if (error || !parsed.success) throw new ServiceUnavailableException('无法核验企微账号与绑定');
    const { accounts, corps } = parsed.data;
    const duplicate = (values: string[]) => new Set(values).size !== values.length;
    if (
      duplicate(corps.map((c) => c.archiveConnectionId)) ||
      duplicate(corps.map((c) => c.corpId)) ||
      duplicate(corps.flatMap((c) => (c.credentialRef ? [c.credentialRef] : []))) ||
      duplicate(accounts.map((a) => a.imBotId)) ||
      duplicate(accounts.map((a) => a.corpId + '/' + a.employeeUserId)) ||
      duplicate(
        accounts.flatMap((a) =>
          a.channel === WECOM_CHANNEL.PEASHOT && a.memberId ? [a.memberId] : [],
        ),
      ) ||
      accounts.some((a) => (a.channel === WECOM_CHANNEL.STRIDE) !== !!a.groupId)
    )
      throw new ServiceUnavailableException('企微配置冲突');
    return parsed.data;
  }
  async executionHeartbeat(
    userId: string,
    bot: string,
    revision: number,
    enabled: boolean,
  ): Promise<number> {
    const { data, error } = await this.db()
      .rpc('wecom_execution_heartbeat', {
        p_user: userId,
        p_bot: bot,
        p_revision: revision,
        p_enabled: enabled,
      })
      .abortSignal(AbortSignal.timeout(3000));
    if (error || !Number.isInteger(data)) throw new ConflictException('执行连接已失效，请重新授权');
    return data;
  }
  async expireConnections(): Promise<void> {
    const { error } = await this.db()
      .rpc('expire_wecom_connections')
      .abortSignal(AbortSignal.timeout(3000));
    if (error) throw new ServiceUnavailableException('无法更新过期连接');
  }
  async archiveAnchor(corpId: string) {
    const { data, error } = await this.db()
      .rpc('wecom_archive_anchor', { p_corp: corpId })
      .abortSignal(AbortSignal.timeout(3000));
    if (error) throw new ServiceUnavailableException('无法核实历史覆盖范围');
    return z
      .object({ seq: z.string().regex(/^[0-9]{1,20}$/), msgid: z.string().min(1) })
      .nullable()
      .parse(data);
  }
  async confirm(actor: string, input: unknown) {
    const id = z.string().min(1).max(192);
    const p = z
      .strictObject({
        corpId: id,
        requestId: id,
        attemptId: id,
        messageId: id,
        verifiedOriginalAttempt: z.literal(true),
      })
      .safeParse(input);
    if (!p.success) throw new BadRequestException('请核实原始请求和发送凭证');
    const { data, error } = await this.db()
      .rpc('wecom_confirm_receipt', { p_actor: actor, p: p.data })
      .abortSignal(AbortSignal.timeout(5000));
    if (error || data !== true) throw new ConflictException('未能匹配唯一的原始尝试及官方记录');
    return { recorded: true };
  }
  async releaseStride(actor: string, input: unknown) {
    const parsed = z
      .strictObject({
        imBotId: wecomId,
        tenantId: wecomId,
        groupId: wecomId,
        revision: z.int().positive(),
      })
      .safeParse(input);
    if (!parsed.success) throw new BadRequestException('请核对原企微号、小组及版本');
    const { imBotId, tenantId, groupId, revision } = parsed.data;
    const { error } = await this.db()
      .rpc('end_stride_membership', {
        p_connection_id: 'stride-primary',
        p_actor: actor,
        p_bot: imBotId,
        p_group: groupId,
        p_tenant: tenantId,
        p_revision: revision,
      })
      .abortSignal(AbortSignal.timeout(5000));
    if (error) throw new ConflictException('解除归属未确认，请核对停托、原尝试和最新 Stride 目录');
    return imBotId;
  }
}
