export interface Tenant {
  id: string;
  name: string;
}

export const TenantRole = {
  GroupLeader: 'group_leader',
  TenantAdmin: 'tenant_admin',
} as const;
export type TenantRole = (typeof TenantRole)[keyof typeof TenantRole];

export const TENANT_ROLE_LABELS: Record<TenantRole, string> = {
  [TenantRole.GroupLeader]: '组长',
  [TenantRole.TenantAdmin]: '组织管理员',
};

export const DASHBOARD_ADMIN_LOGIN = 'cakeadmin';
// A non-deliverable Auth identity. Operators enter only the login name in the dashboard.
export const DASHBOARD_ADMIN_EMAIL = 'cakeadmin@dashboard.cake.invalid';

export function dashboardLoginIdentity(
  input: string,
): { email: string } | { phone: string } | null {
  if (input.trim() === DASHBOARD_ADMIN_LOGIN) return { email: DASHBOARD_ADMIN_EMAIL };
  const phone = normalizeDashboardPhone(input);
  return phone ? { phone } : null;
}

export function isDashboardAdministrator(
  account: Pick<DashboardAccount, 'loginName' | 'organization'>,
): boolean {
  return account.loginName === DASHBOARD_ADMIN_LOGIN && account.organization === 'headquarters';
}

/** Mainland local numbers and explicitly international E.164 numbers are accepted. */
export function normalizeDashboardPhone(input: string): string | null {
  const phone = input.trim();
  if (/^1[3-9]\d{9}$/.test(phone)) return '+86' + phone;
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

export function formatDashboardPhone(phone: string | null | undefined): string | null {
  if (!phone?.startsWith('+86')) return phone ?? null;
  const local = phone.slice(3);
  return normalizeDashboardPhone(local) === phone ? local : phone;
}

export interface DashboardAccount {
  memberId?: string;
  loginName?: typeof DASHBOARD_ADMIN_LOGIN | null;
  userId: string | null;
  name: string;
  organization: string;
  tenantRole: TenantRole | null;
  tenant?: Pick<Tenant, 'name'> & { readsAllTenants?: boolean };
  hostingGroupId?: string | null;
  hostingGroupName?: string | null;
  peaShotBotId?: string | null;
  peaShotCorpId?: string | null;
  peaShotEmployeeId?: string | null;
  wecomDetails?: Array<{
    imBotId: string;
    name: string;
    corpName: string | null;
    employeeUserId: string | null;
    channel: import('./wecom-channel').WecomChannel;
    strideStatus?: number | null;
    hostingEnabled: boolean | null;
  }>;
  phone: string | null;
  disabled: boolean;
}
export interface DashboardAccountPage {
  accounts: Array<DashboardAccount & { userId: string }>;
  total: number;
}

export const DASHBOARD_ACCOUNT_PAGE_SIZE = 50;

export interface TenantAccountSummary extends Tenant {
  accountCount: number;
  hasMembers: boolean;
}

export interface TenantAccountPage {
  tenants: TenantAccountSummary[];
  total: number;
}
