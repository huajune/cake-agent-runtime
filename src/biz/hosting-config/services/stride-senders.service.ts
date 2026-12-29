import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { SupabaseService } from '@infra/supabase/supabase.service';
import { businessTenant, BusinessTenantResolver } from '@infra/supabase/business-tenant';

const id = z.string().min(1);
const sender = z.strictObject({
  imBotId: id,
  platformId: id,
  tenantId: id,
  groupId: id,
  revision: z.int().nonnegative(),
  corpId: id.optional(),
  employeeUserId: id.optional(),
});
export type StrideSender = z.infer<typeof sender>;
export type StrideScope = Pick<
  StrideSender,
  'imBotId' | 'tenantId' | 'revision' | 'platformId' | 'groupId'
>;

@Injectable()
export class StrideSenders {
  constructor(
    private readonly db: SupabaseService,
    private readonly tenants: BusinessTenantResolver,
  ) {}
  /** 一个阶段只读取本批发件号。平台编号和稳定号都必须唯一，不能按经理或同名员工选路。 */
  async current(ids: string[]) {
    const result = new Map<string, StrideSender>();
    if (!ids.length) return result;
    const { data, error } = await this.db
      .getSupabaseClient()
      .rpc('wecom_stride_senders', { p_ids: [...new Set(ids)] })
      .abortSignal(AbortSignal.timeout(5000));
    if (error) throw new Error('stride_sender_unavailable');
    const ambiguous = new Set<string>();
    for (const entry of z.array(sender).parse(data)) {
      for (const key of new Set([entry.imBotId, entry.platformId])) {
        if (result.has(key)) ambiguous.add(key);
        result.set(key, entry);
      }
    }
    for (const key of ambiguous) result.delete(key);
    return result;
  }
  match(senders: Map<string, StrideSender>, id: string, expected?: StrideScope) {
    const current = senders.get(id);
    if (
      !current ||
      businessTenant() === null ||
      (businessTenant() && current.tenantId !== businessTenant())
    )
      return;
    if (
      expected &&
      (expected.tenantId !== current.tenantId ||
        expected.imBotId !== current.imBotId ||
        expected.revision !== current.revision ||
        expected.platformId !== current.platformId ||
        expected.groupId !== current.groupId)
    )
      return;
    return current;
  }
  async resolve(id: string, expected?: StrideScope) {
    if (!id || businessTenant() === null) return;
    return this.match(await this.current([id]), id, expected);
  }
  async forSchedule(input: {
    sessionRef: { sessionId: string };
    anchorAt: number;
    channelIdentity?: { botImId?: string };
  }) {
    const bot =
      input.channelIdentity?.botImId ||
      (await this.tenants.historicalBot(input.sessionRef.sessionId, input.anchorAt));
    if (!bot) return;
    const current = await this.resolve(bot);
    if (!current) return;
    const { tenantId, imBotId, revision, groupId, platformId } = current;
    return { tenantId, imBotId, revision, groupId, platformId };
  }
}
