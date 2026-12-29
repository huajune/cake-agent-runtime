import { WECOM_BOT_STATUS } from '@/api/dashboard-accounts';
import { Fragment, useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, ChevronDown } from 'lucide-react';
import {
  DASHBOARD_ACCOUNT_PAGE_SIZE,
  formatDashboardPhone,
  loadAccounts,
  TENANT_ROLE_LABELS,
  TenantRole,
  type TenantAccountSummary,
} from '@/api/dashboard-accounts';
import type { AccountAction } from '../AccountDialog';
import AccountPagination from '../AccountPagination';
import styles from './index.module.scss';

interface Props {
  tenant: TenantAccountSummary;
  initiallyExpanded: boolean;
  groupNames: ReadonlyMap<string, string>;
  hasHostingGroups: boolean;
  administratorId?: string;
  onAction: (action: AccountAction) => void;
}

export default function TenantAccounts({
  tenant,
  initiallyExpanded,
  groupNames,
  hasHostingGroups,
  administratorId,
  onAction,
}: Props) {
  const [visible, setVisible] = useState<string>();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [requestedPage, setPage] = useState(1);
  const page = Math.min(
    requestedPage,
    Math.max(1, Math.ceil(tenant.accountCount / DASHBOARD_ACCOUNT_PAGE_SIZE)),
  );
  const id = useId();
  const result = useQuery({
    queryKey: ['dashboard-accounts', 'members', tenant.id, page],
    queryFn: () => loadAccounts(tenant.id, page),
    enabled: expanded && tenant.accountCount > 0,
  });
  return (
    <section className={styles.panel} aria-labelledby={id} data-expanded={expanded}>
      <h2>
        <button
          id={id}
          className={styles.heading}
          aria-expanded={expanded}
          aria-controls={id + '-members'}
          onClick={() => setExpanded(!expanded)}
        >
          <Building2 size={18} aria-hidden="true" />
          <span className={styles.tenantName}>{tenant.name}</span>
          <small>{tenant.accountCount} 个账号</small>
          <ChevronDown size={16} className={styles.chevron} aria-hidden="true" />
        </button>
      </h2>
      <div id={id + '-members'} hidden={!expanded}>
        {expanded &&
          (tenant.accountCount === 0 ? (
            <div className={styles.empty}>
              <p>{hasHostingGroups ? '该组织暂无账号，已关联托管小组。' : '该组织暂无账号。'}</p>
              {!tenant.hasMembers && !hasHostingGroups && (
                <button type="button" onClick={() => onAction({ type: 'deleteTenant', tenant })}>
                  删除组织
                </button>
              )}
            </div>
          ) : result.isError ? (
            <p role="alert">
              {result.error.message} <button onClick={() => void result.refetch()}>重试</button>
            </p>
          ) : !result.data ? (
            <p role="status">正在加载账号…</p>
          ) : (
            <>
              <table className={styles.mainTable} role="table" aria-label={tenant.name + '账号'}>
                <thead>
                  <tr>
                    <th scope="col">姓名</th>
                    <th scope="col">登录账号</th>
                    <th scope="col">已绑定渠道</th>
                    <th scope="col">角色</th>
                    <th scope="col">状态</th>
                    <th scope="col">企微明细</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {result.data.accounts.map((account) => {
                    const bound = !!(account.hostingGroupId || account.peaShotBotId);
                    const showing = bound && visible === account.userId;
                    const groupName =
                      account.hostingGroupName ||
                      (account.hostingGroupId &&
                        (groupNames.get(account.hostingGroupId) ?? account.hostingGroupId));
                    const details = account.wecomDetails ?? [];
                    return (
                      <Fragment key={account.userId}>
                        <tr className={styles.accountRow} data-expanded={showing || undefined}>
                          <td>{account.name}</td>
                          <td>
                            <span className={styles.mobileLabel} aria-hidden="true">
                              登录账号
                            </span>
                            {account.loginName ?? formatDashboardPhone(account.phone)}
                          </td>
                          <td>
                            <span className={styles.mobileLabel} aria-hidden="true">
                              已绑定渠道
                            </span>
                            <span className={styles.tags}>
                              {account.hostingGroupId && (
                                <span className={styles.stride}>Stride</span>
                              )}
                              {account.peaShotBotId && <span className={styles.pea}>PeaShot</span>}
                              {!bound && (
                                <span className={styles.mutedText}>
                                  {account.tenantRole === TenantRole.GroupLeader ? '未绑定' : '—'}
                                </span>
                              )}
                            </span>
                          </td>
                          <td>
                            <span className={styles.mobileLabel} aria-hidden="true">
                              角色
                            </span>
                            {account.loginName ? (
                              '系统管理员'
                            ) : account.tenantRole ? (
                              TENANT_ROLE_LABELS[account.tenantRole]
                            ) : (
                              <span className={styles.mutedText}>—</span>
                            )}
                          </td>
                          <td>
                            <span className={account.disabled ? styles.disabled : styles.active}>
                              {account.disabled ? '已停用' : '已开通'}
                            </span>
                          </td>
                          <td>
                            {bound ? (
                              <button
                                type="button"
                                className={styles.view}
                                aria-expanded={showing}
                                aria-label={showing ? '收起 ▴' : '查看 ▾'}
                                onClick={() => setVisible(showing ? undefined : account.userId)}
                              >
                                <span>{showing ? '收起' : '查看'}</span>
                                <ChevronDown
                                  size={13}
                                  className={styles.viewChevron}
                                  aria-hidden="true"
                                />
                              </button>
                            ) : (
                              <span className={styles.mutedText}>—</span>
                            )}
                          </td>
                          <td>
                            <div className={styles.actions}>
                              {!account.disabled &&
                                account.tenantRole === TenantRole.GroupLeader &&
                                account.memberId && (
                                  <button onClick={() => onAction({ type: 'bind', account })}>
                                    托管绑定
                                  </button>
                                )}
                              {account.disabled ? (
                                !account.loginName ? (
                                  <>
                                    <button onClick={() => onAction({ type: 'restore', account })}>
                                      恢复账号
                                    </button>
                                    <button
                                      className={styles.danger}
                                      onClick={() => onAction({ type: 'deleteLogin', account })}
                                    >
                                      删除账号
                                    </button>
                                  </>
                                ) : (
                                  <span className={styles.mutedText}>—</span>
                                )
                              ) : (
                                <>
                                  <button onClick={() => onAction({ type: 'reset', account })}>
                                    重置密码
                                  </button>
                                  {account.userId !== administratorId && (
                                    <button
                                      className={styles.danger}
                                      onClick={() => onAction({ type: 'disable', account })}
                                    >
                                      停用
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                        {showing && (
                          <tr className={styles.detail}>
                            <td colSpan={7}>
                              {groupName &&
                                !details.some((row) => row.channel === 'wecom-stride') && (
                                  <p className={styles.detailEmpty}>{groupName}暂无企微号</p>
                                )}
                              {!!details.length && (
                                <div className={styles.detailTableWrap}>
                                  <table
                                    className={styles.detailTable}
                                    aria-label={account.name + '的企微明细'}
                                  >
                                    <thead>
                                      <tr>
                                        {[
                                          '企微账号',
                                          '所属企业',
                                          '企微 ID',
                                          '托管方式',
                                          '连接状态',
                                          '托管状态',
                                        ].map((label) => (
                                          <th scope="col" key={label}>
                                            {label}
                                          </th>
                                        ))}
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {details.map((row) => {
                                        const personal = row.channel === 'wecom-peashot';
                                        return (
                                          <tr key={row.channel + '-' + row.imBotId}>
                                            <td className={styles.detailName}>{row.name || '—'}</td>
                                            <td>{row.corpName || '—'}</td>
                                            <td className={styles.detailId}>
                                              {row.employeeUserId || '—'}
                                            </td>
                                            <td>
                                              <span className={styles.channelCell}>
                                                {personal ? (
                                                  <span className={styles.pea}>PeaShot</span>
                                                ) : (
                                                  <>
                                                    <span className={styles.stride}>Stride</span>
                                                    {groupName && (
                                                      <small className={styles.detailGroup}>
                                                        （{groupName}）
                                                      </small>
                                                    )}
                                                  </>
                                                )}
                                              </span>
                                            </td>
                                            <td>
                                              {personal
                                                ? row.hostingEnabled
                                                  ? '已建联'
                                                  : '未建联'
                                                : row.strideStatus == null
                                                  ? '待同步'
                                                  : row.strideStatus === WECOM_BOT_STATUS.ONLINE
                                                    ? '已登录'
                                                    : '未登录'}
                                            </td>
                                            <td>
                                              {row.hostingEnabled == null ? (
                                                <span className={styles.mutedText}>—</span>
                                              ) : row.hostingEnabled ? (
                                                <span className={styles.hostingOn}>托管中</span>
                                              ) : (
                                                <span className={styles.hostingOff}>已暂停</span>
                                              )}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
              <AccountPagination
                label={tenant.name + '账号分页'}
                page={page}
                total={result.data.total}
                onChange={setPage}
              />
            </>
          ))}
      </div>
    </section>
  );
}
