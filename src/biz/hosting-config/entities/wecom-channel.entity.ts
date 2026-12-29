import type { WecomChannel } from '@/types/wecom-channel';

/** 持久化字段。运行时使用 wecom_channel_directory 的授权投影，禁止向浏览器透传审计字段。 */
interface WecomRevision {
  revision: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

/** @table public.hosting_accounts */
export interface HostingAccountEntity extends WecomRevision {
  bot_im_id: string;
  corp_id: string;
  wecom_user_id: string;
  tenant_id: string;
  group_id: string | null;
  execution_expires_at: string | null;
  member_id: string | null;
  channel: WecomChannel;
  hosting_enabled: boolean;
  effective_at: string;
}
