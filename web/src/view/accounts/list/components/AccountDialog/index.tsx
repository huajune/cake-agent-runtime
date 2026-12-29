import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Info, X } from 'lucide-react';
import {
  saveHostingBindings,
  type ManagedHostingGroup,
  deleteEmptyTenant,
  deleteAccountLogin,
  disableAccount,
  formatDashboardPhone,
  normalizeDashboardPhone,
  openAccount,
  resetAccountPassword,
  restoreAccount,
  registerTenant,
  TENANT_ROLE_LABELS,
  TenantRole,
  type DashboardAccount,
  type Tenant,
} from '@/api/dashboard-accounts';
import HostingGroupPicker from '../HostingGroupPicker';
import styles from './index.module.scss';

export type AccountAction =
  | { type: 'register' | 'open'; account?: undefined }
  | { type: 'deleteTenant'; tenant: Tenant; account?: undefined }
  | { type: 'reset' | 'disable' | 'restore' | 'deleteLogin' | 'bind'; account: DashboardAccount };
const titles = {
  register: '登记组织',
  deleteTenant: '删除组织',
  bind: '托管绑定',
  open: '开通账号',
  reset: '重置密码',
  disable: '停用账号',
  restore: '恢复账号',
  deleteLogin: '删除账号',
};

export default function AccountDialog({
  action,
  groups,
  tenants,
  onClose,
  onSaved,
}: {
  action: AccountAction;
  groups: ManagedHostingGroup[];
  tenants: Tenant[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const account = action.account;
  const [organization, setOrganization] = useState<string>(account?.organization ?? '');
  const [tenantRole, setTenantRole] = useState<TenantRole>(
    account?.tenantRole ?? TenantRole.GroupLeader,
  );
  const [groupId, setGroupId] = useState(account?.hostingGroupId ?? '');
  const [corp, setCorp] = useState(account?.peaShotCorpId ?? '');
  const [employee, setEmployee] = useState(account?.peaShotEmployeeId ?? '');
  const showGroupPicker =
    action.type === 'bind' || (action.type === 'open' && tenantRole === TenantRole.GroupLeader);
  const selected = showGroupPicker ? groups.find((group) => group.id === groupId) : undefined;
  const binding = selected
    ? {
        groupId: selected.id,
        previousGroupId: account?.hostingGroupId ?? null,
        previousOwnerId: selected.ownerId,
      }
    : undefined;
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') || '');
    const corpId = corp.trim(),
      employeeUserId = employee.trim();
    if (showGroupPicker && !!corpId !== !!employeeUserId) {
      setError('请同时填写企业 CorpID 和员工 UserID，或同时留空。');
      return;
    }
    const personalChanged =
      corpId !== (account?.peaShotCorpId ?? '') ||
      employeeUserId !== (account?.peaShotEmployeeId ?? '');
    setBusy(true);
    setError('');
    try {
      switch (action.type) {
        case 'register':
          await registerTenant(String(data.get('name') ?? '').trim());
          break;
        case 'deleteTenant':
          await deleteEmptyTenant(action.tenant.id);
          break;
        case 'bind':
          if (!account?.memberId) throw new Error('成员信息不完整');
          if (groupId && groupId !== account.hostingGroupId && !selected)
            throw new Error('请重新选择小组');
          await saveHostingBindings(
            account.memberId,
            account.organization,
            groupId !== (account.hostingGroupId ?? '')
              ? (binding ?? {
                  groupId: null,
                  previousGroupId: account.hostingGroupId ?? null,
                  previousOwnerId: null,
                })
              : undefined,
            personalChanged
              ? {
                  corpId: corpId || null,
                  employeeUserId: employeeUserId || null,
                  previousBotId: account.peaShotBotId ?? null,
                }
              : undefined,
          );
          break;
        case 'open': {
          const phone = normalizeDashboardPhone(String(data.get('phone') || ''));
          if (!phone) throw new Error('请输入有效的手机号');
          await openAccount({
            name: String(data.get('name') || '').trim(),
            phone,
            organization,
            tenantRole,
            password,
            ...(binding && { hostingBinding: binding }),
            ...(showGroupPicker && corpId && { peaShotBinding: { corpId, employeeUserId } }),
          });
          break;
        }
        case 'reset':
          await resetAccountPassword(action.account.userId!, password);
          break;
        case 'disable':
          await disableAccount(action.account.userId!);
          break;
        case 'restore':
          await restoreAccount(action.account.userId!);
          break;
        case 'deleteLogin':
          await deleteAccountLogin(action.account.userId!);
          break;
      }
      onSaved(action.type === 'deleteLogin' ? '账号已注销' : titles[action.type] + '成功');
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试');
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="account-action-title"
      className={styles.dialog}
      data-action={action.type}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form onSubmit={submit}>
        <div className={styles.title}>
          <h2 id="account-action-title">{titles[action.type]}</h2>
          <button
            className={styles.closeButton}
            aria-label="关闭"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {action.type === 'deleteTenant' && (
          <p>确认删除「{action.tenant.name}」？删除后无法恢复。</p>
        )}
        {action.type === 'register' && (
          <label>
            组织名称
            <input name="name" required maxLength={100} autoFocus />
          </label>
        )}
        {account && (
          <p className={action.type === 'bind' ? styles.identity : styles.accountLine}>
            <span className={styles.identityPrimary}>
              <span className={styles.identityName}>{account.name}</span>
              <span className={styles.identitySep} aria-hidden="true">
                ·
              </span>
              <span className={styles.identityLogin}>
                {account.loginName ?? formatDashboardPhone(account.phone)}
              </span>
            </span>
            {action.type === 'bind' && (
              <small className={styles.identityMeta}>
                <span>
                  <span className={styles.metaLabel}>所属组织</span>
                  {account.tenant?.name ?? account.organization}
                </span>
                {account.tenantRole && (
                  <span>
                    <span className={styles.metaLabel}>角色</span>
                    {TENANT_ROLE_LABELS[account.tenantRole]}
                  </span>
                )}
              </small>
            )}
          </p>
        )}
        {action.type === 'open' && (
          <div className={styles.basic}>
            <label>
              姓名
              <input placeholder="请输入姓名" name="name" maxLength={80} required />
            </label>
            <label>
              手机号
              <input placeholder="请输入手机号" name="phone" type="tel" required />
            </label>
            <label>
              所属组织
              <select
                name="organization"
                value={organization}
                onChange={(e) => {
                  setOrganization(e.target.value);
                  setGroupId('');
                  setCorp('');
                  setEmployee('');
                }}
                required
              >
                <option value="" disabled>
                  请选择组织
                </option>
                {tenants.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              角色
              <select
                name="tenantRole"
                value={tenantRole}
                onChange={(event) => {
                  setTenantRole(event.target.value as TenantRole);
                  setGroupId('');
                  setCorp('');
                  setEmployee('');
                }}
                required
              >
                {Object.values(TenantRole).map((role) => (
                  <option value={role} key={role}>
                    {TENANT_ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        {(action.type === 'open' || action.type === 'reset') && (
          <label>
            {action.type === 'open' ? '初始密码' : '新密码'}
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              placeholder="至少 8 个字符"
              minLength={8}
              required
            />
          </label>
        )}
        {showGroupPicker && (
          <>
            <section className={styles.binding} data-channel="stride">
              <h3>
                <span className={styles.channelTitle}>Stride 托管</span>
                <small
                  className={styles.statusPill}
                  data-state={!account ? 'optional' : account.hostingGroupId ? 'bound' : 'unbound'}
                >
                  {!account ? '可选' : account.hostingGroupId ? '已绑定' : '未绑定'}
                </small>
              </h3>
              <HostingGroupPicker
                groups={groups}
                account={account}
                organization={organization}
                selectedId={groupId}
                onSelect={setGroupId}
              />
              {!groups.length && <p>暂无可选小组，仍可单独绑定 PeaShot。</p>}
            </section>
            <section className={styles.binding} data-channel="peashot">
              <h3>
                <span className={styles.channelTitle}>PeaShot 托管</span>
                <small
                  className={styles.statusPill}
                  data-state={!account ? 'optional' : account.peaShotBotId ? 'bound' : 'unbound'}
                >
                  {!account ? '可选' : account.peaShotBotId ? '已绑定' : '未绑定'}
                </small>
              </h3>
              <label>
                企业 CorpID
                <input
                  id="binding-corp"
                  name="corpId"
                  placeholder="请输入企业 CorpID"
                  autoComplete="off"
                  value={corp}
                  onChange={(e) => setCorp(e.target.value)}
                />
              </label>
              <label>
                员工 UserID
                <input
                  name="employeeUserId"
                  placeholder="请输入企业微信员工 UserID"
                  autoComplete="off"
                  value={employee}
                  onChange={(e) => setEmployee(e.target.value)}
                />
              </label>
            </section>
            <p className={styles.reminder}>
              <Info size={15} className={styles.reminderIcon} aria-hidden="true" />
              <span>保存后由本人授权连接，连接成功后自动托管。清空两个 ID 可解除个人绑定。</span>
            </p>
          </>
        )}
        {action.type === 'disable' && <p>停用后，该员工将失去后台访问权限。</p>}
        {action.type === 'restore' && <p>恢复后，该员工可以用原密码登录。</p>}
        {action.type === 'deleteLogin' && (
          <p>
            删除后，登录资格立即失效，账号将从名单中移除。成员档案、负责的小组和历史业务记录都会保留。
          </p>
        )}
        {error && (
          <p role="alert" className={styles.danger}>
            {error}
          </p>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" disabled={busy} className={styles.primary}>
            {busy ? '正在保存…' : action.type === 'bind' ? '确认绑定' : titles[action.type]}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
