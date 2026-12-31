import { z } from 'zod';

export const WECOM_CHANNEL = { STRIDE: 'wecom-stride', PEASHOT: 'wecom-peashot' } as const;
export const channelSchema = z.enum(WECOM_CHANNEL);
export type WecomChannel = z.infer<typeof channelSchema>;

/** 仅用于后台聊天详情。原始存档 source 及业务侧人工接管判据保持不变。 */
export const replySenderSchema = z.enum(['ai', 'human']);
export type ReplySender = z.infer<typeof replySenderSchema>;

export const wecomId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$/);
export const corpIdSchema = wecomId.max(80).refine((id) => id !== 'group_callback_org');
export const corpFields = z.strictObject({
  name: z.string().trim().min(1).max(80),
  archiveConnectionId: wecomId.refine((id) => id !== 'stride-primary'),
  credentialRef: wecomId,
});
export const corpSchema = corpFields.extend({
  corpId: corpIdSchema,
  revision: z.int().positive(),
});
export const bindingFields = z.strictObject({
  corpId: corpIdSchema,
  employeeUserId: wecomId,
  channel: channelSchema,
  hostingEnabled: z.boolean().default(false),
  memberId: z.uuid().optional(),
  groupId: wecomId.optional(),
  tenantId: wecomId,
});
export const wecomBindingSchema = bindingFields.extend({
  revision: z.int().positive(),
  effectiveAt: z.iso.datetime({ offset: true }),
});
export const accountSchema = wecomBindingSchema.extend({
  imBotId: wecomId,
  memberActive: z.boolean(),
  strideVerified: z.boolean(),
  strideBotId: wecomId.optional(),
  strideRevision: z.int().nonnegative().optional(),
  archiveVerified: z.boolean(),
});
export type WecomCorp = z.infer<typeof corpSchema>;
export type WecomBinding = z.infer<typeof wecomBindingSchema>;
export type WecomAccount = z.infer<typeof accountSchema>;
export const directorySchema = z.strictObject({
  corps: z.array(corpSchema),
  accounts: z.array(accountSchema),
});
export type WecomDirectory = z.infer<typeof directorySchema>;
export interface ArchiveIdentity {
  corpId: string;
  employeeUserId: string;
  msgid: string;
  seq: string;
  historyOnly: boolean;
  blocker?: boolean;
}

export interface ChannelDecision {
  channel: WecomChannel;
  connectionId: string;
  corpId: string;
  revision: number;
  corpRevision: number;
  tenantId: string;
  imBotId: string;
  memberId?: string;
  employeeUserId: string;
}

export function deliveryFor(
  directory: WecomDirectory,
  bot: string,
  tenant: string,
  proactive = false,
): ChannelDecision | undefined {
  return resolveBinding(directory, bot, tenant, false, proactive);
}

/** v3 仅核验登录和会话。观察可先于开托管，账号与存档授权仍必须有效。 */
export function observationFor(
  directory: WecomDirectory,
  bot: string,
  tenant: string,
): ChannelDecision | undefined {
  return resolveBinding(directory, bot, tenant, true);
}

function resolveBinding(
  directory: WecomDirectory,
  bot: string,
  tenant: string,
  observe: boolean,
  proactive = false,
): ChannelDecision | undefined {
  const a = directory.accounts.find((x) => x.imBotId === bot);
  if (!a) return undefined;
  const c = directory.corps.find((x) => x.corpId === a.corpId);
  const desktop = a.channel === WECOM_CHANNEL.PEASHOT;
  const revision = proactive ? a.strideRevision : a.revision;
  if (desktop && !c) throw new Error('wecom_route_disabled');
  if (
    revision === undefined ||
    a.tenantId !== tenant ||
    (observe ? !desktop : proactive ? desktop : !a.hostingEnabled) ||
    (desktop
      ? !a.memberId || !a.memberActive || !a.archiveVerified || !c?.credentialRef
      : !a.strideVerified || !a.groupId)
  )
    throw new Error('wecom_route_disabled');
  return {
    channel: a.channel,
    connectionId: desktop ? c!.archiveConnectionId : 'stride-primary',
    corpId: a.corpId,
    revision,
    corpRevision: desktop ? c!.revision : 0,
    tenantId: tenant,
    imBotId: bot,
    memberId: desktop ? a.memberId : undefined,
    employeeUserId: a.employeeUserId,
  };
}

export interface StrideTarget {
  imBotId: string;
  revision?: number;
  chatId?: string;
  imContactId?: string;
}
