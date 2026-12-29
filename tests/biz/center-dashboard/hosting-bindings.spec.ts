import { ConfigService } from '@nestjs/config';
import { HostingBindingsService } from '@biz/center-dashboard/hosting-bindings.service';
import type { HostingBindingsRepository } from '@biz/center-dashboard/hosting-bindings.repository';
import type { CenterScopeService } from '@biz/center-dashboard/center-scope.service';
import type { CronRunnerService } from '@infra/queue/cron-runner.service';
import type { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';

describe('Daily Stride directory synchronization', () => {
  const directory = { getAllGroups: jest.fn() };
  const accounts = { getConfiguredBotList: jest.fn() };
  const db = { call: jest.fn(), directory: jest.fn() };
  const wecom = { read: jest.fn() };
  const scope = { invalidate: jest.fn() };
  const cron = { run: jest.fn() };
  const make = (settings: Record<string, string> = {}) =>
    new HostingBindingsService(
      db as unknown as HostingBindingsRepository,
      directory,
      accounts,
      scope as unknown as CenterScopeService,
      cron as unknown as CronRunnerService,
      { get: (key: string) => settings[key] } as ConfigService,
      wecom as unknown as WecomDirectoryService,
    );
  beforeEach(() => {
    jest.resetAllMocks();
    directory.getAllGroups.mockResolvedValue([
      { id: 'a', name: '杨晶组' },
      { id: 'b', name: '空组' },
    ]);
    accounts.getConfiguredBotList.mockResolvedValue([
      { wxid: 'wx-a', groupId: 'a', name: '值班号', corpId: 'ww_demo', wecomUserId: 'staff' },
    ]);
  });
  it('个人号独立保存不读取 Stride，双项修改仅发出一次保存请求', async () => {
    const service = make(),
      personal = { corpId: 'ww_demo', employeeUserId: 'staff' };
    await service.save('member', 'tenant', 'actor', undefined, personal);
    expect(directory.getAllGroups).not.toHaveBeenCalled();
    expect(db.call).toHaveBeenCalledWith('save_hosting_bindings', {
      p_member_id: 'member',
      p_tenant: 'tenant',
      p_actor: 'actor',
      p_peashot: personal,
    });
    db.call.mockClear();
    const group = { groupId: 'a', previousGroupId: null, previousOwnerId: null };
    await service.save('member', 'tenant', 'actor', group, personal);
    expect(db.call.mock.calls.map(([method]) => method)).toEqual([
      'sync_hosting_directory',
      'save_hosting_bindings',
    ]);
    expect(db.call.mock.calls[1][1]).toMatchObject({ p_stride: group, p_peashot: personal });
  });
  it('coalesces overlapping manual and scheduled reads and submits a complete snapshot', async () => {
    const service = make();
    await Promise.all([service.sync(), service.sync()]);
    expect(directory.getAllGroups).toHaveBeenCalledTimes(1);
    expect(accounts.getConfiguredBotList).toHaveBeenCalledWith(true, expect.any(AbortSignal));
    expect(db.call).toHaveBeenCalledWith('sync_hosting_directory', {
      p_started_at: expect.any(String),
      p_groups: [
        { id: 'a', name: '杨晶组' },
        { id: 'b', name: '空组' },
      ],
      p_bots: [
        {
          id: 'wx-a',
          group_id: 'a',
          name: '值班号',
          corp_id: 'ww_demo',
          employee_user_id: 'staff',
        },
      ],
    });
  });
  describe('Stride 发布前核验', () => {
    const ready = {
      imBotId: 'wx-a',
      groupId: 'a',
      tenantId: 'henan',
      channel: 'wecom-stride',
      strideVerified: true,
      hostingEnabled: false,
    };
    beforeEach(() => {
      db.directory.mockResolvedValue({
        groups: [
          { id: 'a', tenantId: 'henan', bots: [{ id: 'wx-a' }] },
          { id: 'b', tenantId: null, bots: [{ id: 'unassigned' }] },
        ],
      });
      wecom.read.mockResolvedValue({ accounts: [ready] });
    });
    it('从旧版空账号表恢复已登记的名册，重启时不依赖上游，不重开停托号', async () => {
      wecom.read.mockResolvedValueOnce({ accounts: [] });
      const service = make();
      await service.prepareStride();
      expect(wecom.read).toHaveBeenCalledTimes(2);
      await service.prepareStride();
      expect(db.call.mock.calls.map(([method]) => method)).toEqual([
        'sync_stride_upgrade_directory',
      ]);
      expect(accounts.getConfiguredBotList).toHaveBeenCalledTimes(1);
    });
    it.each([
      [],
      [{ wxid: 'wx-a', groupId: 'a' }],
      [{ wxid: 'wx-a', groupId: 'b', corpId: 'ww_demo', wecomUserId: 'staff' }],
    ])('旧号缺失、缺双标识或小组冲突时保留原快照 %#', async (...bots) => {
      wecom.read.mockResolvedValue({ accounts: [] });
      accounts.getConfiguredBotList.mockResolvedValue(bots);
      await expect(make().prepareStride()).rejects.toThrow('Stride');
      expect(db.call).not.toHaveBeenCalled();
    });
    it('同步结果仍不可用时不报告就绪', async () => {
      wecom.read.mockResolvedValue({ accounts: [{ ...ready, strideVerified: false }] });
      await expect(make().prepareStride()).rejects.toThrow('Stride');
      expect(db.call).toHaveBeenCalledTimes(1);
    });
    it('日常重同步也不能用缺少身份的返回值覆盖正常名册', async () => {
      accounts.getConfiguredBotList.mockResolvedValue([{ wxid: 'wx-a', groupId: 'a' }]);
      await expect(make().sync()).rejects.toThrow('保留原快照');
      expect(db.call).not.toHaveBeenCalled();
    });
    it('已换平台号的存量账号按平台号核对，仍按原有稳定号复查', async () => {
      const rotated = { ...ready, strideBotId: 'new-address' };
      wecom.read
        .mockResolvedValueOnce({ accounts: [{ ...rotated, strideVerified: false }] })
        .mockResolvedValue({ accounts: [rotated] });
      accounts.getConfiguredBotList.mockResolvedValue([
        { wxid: 'new-address', groupId: 'a', corpId: 'ww_demo', wecomUserId: 'staff' },
      ]);
      await make().prepareStride();
      expect(db.call).toHaveBeenCalledTimes(1);
    });
    it('已明确由桌面托管的账号不改回 Stride', async () => {
      wecom.read.mockResolvedValue({
        accounts: [{ ...ready, channel: 'wecom-peashot', strideVerified: false }],
      });
      await make().prepareStride();
      expect(accounts.getConfiguredBotList).not.toHaveBeenCalled();
    });
  });
  it('a partial read leaves the last snapshot and ownership untouched; the next sync can recover', async () => {
    const service = make();
    accounts.getConfiguredBotList.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.sync()).rejects.toThrow('读取失败');
    expect(db.call).not.toHaveBeenCalled();
    await expect(service.sync()).resolves.toBe(3);
  });
  it('acquires the managed cron lease before polling Stride', async () => {
    const limits = { checkpoint: jest.fn(), recordProcessed: jest.fn() };
    cron.run.mockImplementation((_id, _limits, fn) => fn(limits));
    db.call.mockResolvedValue(0);
    await make({ NODE_ENV: 'production' }).scheduledSync();
    expect(cron.run).toHaveBeenCalledTimes(1);
    expect(db.call.mock.calls.map((c) => c[0])).toEqual(['sync_hosting_directory']);
    await make({ NODE_ENV: 'development' }).scheduledSync();
    expect(cron.run).toHaveBeenCalledTimes(1);
  });
});
