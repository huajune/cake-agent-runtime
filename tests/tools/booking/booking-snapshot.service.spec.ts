import { BookingSnapshotService } from '@tools/booking/booking-snapshot.service';
import { parseLocalDateTime } from '@infra/utils/date.util';
import { runForTenant } from '@infra/supabase/business-tenant';

const NOW = parseLocalDateTime('2026-09-22 10:00:00')!.getTime();

describe('BookingSnapshotService', () => {
  const sponge = { fetchSignupWorkOrders: jest.fn() };
  const redis = { get: jest.fn(), setex: jest.fn(), del: jest.fn() };
  const hosting = { resolveDulidayToken: jest.fn() };
  const tracer = { emit: jest.fn() };

  const baseInput = {
    phone: '18271421690',
    botImId: 'bot-1',
    corpId: 'corp-1',
    userId: 'user-1',
    knownCandidateNames: ['张三'],
    now: NOW,
  };

  const supplierOrder = {
    workOrderId: 464227,
    jobId: 529005,
    brandName: '肯德基',
    currentStatus: '约面成功',
    signupSource: 'SUPPLIER',
    signUpTime: '2026-09-20 10:00:00',
    interviewTime: '2026-09-25 14:00',
    candidateName: '张三',
  };

  const service = () =>
    new BookingSnapshotService(sponge as never, redis as never, hosting as never, tracer as never);

  beforeEach(() => {
    jest.clearAllMocks();
    hosting.resolveDulidayToken.mockResolvedValue('token-1');
    redis.get.mockResolvedValue(null);
    redis.setex.mockResolvedValue(undefined);
    redis.del.mockResolvedValue(1);
    sponge.fetchSignupWorkOrders.mockResolvedValue({
      candidateName: '张三',
      total: 1,
      workOrders: [supplierOrder],
    });
  });

  describe('hasOpenWorkOrders（清 booked 终态前的不带状态复查）', () => {
    it('不带 currentStatus 过滤查一次；名下有约面在途或面试通过待上岗 → true，全是终态 → false', async () => {
      sponge.fetchSignupWorkOrders.mockResolvedValue({
        workOrders: [
          { ...supplierOrder, currentStatus: '约面取消' },
          {
            ...supplierOrder,
            workOrderId: 2,
            currentStatus: '面试成功',
            signUpTime: '2026-08-01 10:00:00',
          },
        ],
      });
      await expect(
        service().hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1', now: NOW }),
      ).resolves.toBe(true);
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledWith(
        { phone: '18271421690' },
        { botImId: 'bot-1' },
        { timeoutMs: 3000, allowDefaultToken: false },
      );
      // 不读不写缓存
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.setex).not.toHaveBeenCalled();

      sponge.fetchSignupWorkOrders.mockResolvedValue({
        workOrders: [
          { ...supplierOrder, currentStatus: '约面取消' },
          { ...supplierOrder, workOrderId: 2, currentStatus: '上岗成功' },
        ],
      });
      await expect(
        service().hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1', now: NOW }),
      ).resolves.toBe(false);
    });

    it('无 token / 非候选人号段 / 海绵失败 / 熔断中 → null（未知，调用方不得清终态）', async () => {
      hosting.resolveDulidayToken.mockResolvedValue(null);
      await expect(
        service().hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1' }),
      ).resolves.toBeNull();
      expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();

      hosting.resolveDulidayToken.mockResolvedValue('token-1');
      await expect(
        service().hasOpenWorkOrders({ phone: '10086', botImId: 'bot-1' }),
      ).resolves.toBeNull();

      sponge.fetchSignupWorkOrders.mockRejectedValue(new Error('timeout'));
      const svc = service();
      await expect(
        svc.hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1', now: NOW }),
      ).resolves.toBeNull();
      // 失败计入同账号熔断：连续 3 次后开断，第 4 次不再打海绵
      await svc.hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1', now: NOW });
      await svc.hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1', now: NOW });
      sponge.fetchSignupWorkOrders.mockClear();
      await expect(
        svc.hasOpenWorkOrders({ phone: '18271421690', botImId: 'bot-1', now: NOW + 1000 }),
      ).resolves.toBeNull();
      expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
    });
  });

  it('用本会话账号 token 按手机号查一次，不把状态文案传作查询枚举，3 秒超时且禁止回退默认 token', async () => {
    const result = await service().load(baseInput);

    expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledWith(
      { phone: '18271421690' },
      { botImId: 'bot-1' },
      { timeoutMs: 3000, allowDefaultToken: false },
    );
    expect(result).toMatchObject({
      status: 'ok',
      fromCache: false,
      candidateName: '张三',
      entries: [
        expect.objectContaining({
          workOrderId: 464227,
          signupSource: 'SUPPLIER',
          ownedByCandidate: true,
        }),
      ],
    });
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'booking_snapshot', status: 'ok', supplierCount: 1 }),
    );
  });

  it('本地再过滤：老报名且面试已过的在途单剔除，老报名但面试在未来保留', async () => {
    sponge.fetchSignupWorkOrders.mockResolvedValue({
      candidateName: '张三',
      workOrders: [
        {
          ...supplierOrder,
          workOrderId: 1,
          signUpTime: '2026-08-01 09:00:00',
          interviewTime: '2026-08-05 14:00',
        },
        {
          ...supplierOrder,
          workOrderId: 2,
          signUpTime: '2026-08-01 09:00:00',
          interviewTime: '2026-09-30 14:00',
        },
      ],
    });
    const result = await service().load(baseInput);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.entries.map((entry) => entry.workOrderId)).toEqual([2]);
  });

  it('本人校验：海绵姓名与会话/档案姓名不一致 → ownedByCandidate=false 但仍在快照里', async () => {
    const result = await service().load({ ...baseInput, knownCandidateNames: ['李四'] });
    expect(result).toMatchObject({
      status: 'ok',
      entries: [expect.objectContaining({ workOrderId: 464227, ownedByCandidate: false })],
    });
  });

  it('5 分钟缓存按手机号+账号写入，并按候选人身份镜像一份', async () => {
    await service().load(baseInput);
    expect(redis.setex).toHaveBeenCalledWith(
      'booking:snapshot:bot-1:18271421690',
      300,
      expect.objectContaining({ fetchedAt: NOW }),
    );
    expect(redis.setex).toHaveBeenCalledWith(
      'booking:snapshot:candidate:corp-1:user-1',
      300,
      expect.objectContaining({ fetchedAt: NOW }),
    );
  });

  it('近 30 天面试或上岗成功的本人记录从原列表派生，缓存命中重新核验归属和截止边界', async () => {
    const old = '2026-08-01 10:00';
    const fresh = '2026-09-21 10:00';
    const edge = '2026-08-23 10:00';
    sponge.fetchSignupWorkOrders.mockResolvedValue({
      candidateName: '张三',
      workOrders: [
        supplierOrder,
        {
          workOrderId: 1,
          jobId: '787',
          currentStatus: '面试成功',
          interviewPassTime: edge,
          signUpTime: old,
        },
        { workOrderId: 2, currentStatus: '上岗成功', signUpTime: fresh },
        { workOrderId: 3, currentStatus: '面试成功', signUpTime: old },
        { workOrderId: 4, currentStatus: '面试成功', interviewPassTime: '2026-09-25 12:00' },
        { workOrderId: 5, currentStatus: '面试失败', signUpTime: fresh },
        { workOrderId: 6, currentStatus: '面试成功', candidateName: '李四', signUpTime: fresh },
        { workOrderId: 7, currentStatus: '上岗成功' },
      ],
    });
    const svc = service();
    const initial = await svc.load(baseInput);
    if (initial.status !== 'ok') throw Error('expected snapshot');
    expect(initial.entries.map((entry) => entry.workOrderId)).toEqual([supplierOrder.workOrderId]);
    expect(initial.recentPostInterviewEntries?.map((entry) => entry.workOrderId)).toEqual([1, 2]);
    expect(initial.recentPostInterviewEntries?.[0].jobId).toBe(787);
    redis.get.mockResolvedValue(initial);
    const next = await svc.load({ ...baseInput, now: NOW + 60000 });
    expect(next).toMatchObject({
      fromCache: true,
      recentPostInterviewEntries: [{ workOrderId: 2 }],
    });
    if (next.status === 'ok') expect(next.recentPostInterviewEntries?.[0].jobId).toBeUndefined();
    const other = await svc.load({ ...baseInput, knownCandidateNames: ['李四'] });
    expect(other).toMatchObject({ recentPostInterviewEntries: [{ workOrderId: 6 }] });
    const unknown = await svc.load({ ...baseInput, knownCandidateNames: [] });
    expect(unknown).toMatchObject({ recentPostInterviewEntries: [] });
    expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(1);
  });

  it('本人面后记录允许 5 分钟时钟漂移，超界一秒即排除，重复工单仅展示一次', async () => {
    const onEdge = {
      workOrderId: 1,
      currentStatus: '面试成功',
      interviewPassTime: '2026-09-22 10:05:00',
    };
    sponge.fetchSignupWorkOrders.mockResolvedValue({
      candidateName: '张三',
      workOrders: [
        onEdge,
        onEdge,
        { ...onEdge, workOrderId: 2, interviewPassTime: '2026-09-22 10:05:01' },
      ],
    });
    await expect(service().load(baseInput)).resolves.toMatchObject({
      entries: [],
      recentPostInterviewEntries: [{ workOrderId: 1 }],
    });
  });

  it('缺 allWorkOrders 的旧 Redis 快照正常返回在途工单和空面后记录', async () => {
    const svc = service();
    const fresh = await svc.load(baseInput);
    if (fresh.status !== 'ok') throw Error('expected snapshot');
    redis.get.mockResolvedValue({
      fetchedAt: fresh.fetchedAt,
      candidateName: fresh.candidateName,
      entries: fresh.entries,
    });
    await expect(svc.load(baseInput)).resolves.toMatchObject({
      status: 'ok',
      fromCache: true,
      entries: [{ workOrderId: supplierOrder.workOrderId, ownedByCandidate: true }],
      recentPostInterviewEntries: [],
    });
    expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(1);
  });

  it('候选人预约快照只读取当前组织的缓存', async () => {
    const cache = new Map<string, unknown>();
    redis.get.mockImplementation(async (key: string) => cache.get(key) ?? null);
    redis.setex.mockImplementation(async (key: string, _ttl: number, value: unknown) =>
      cache.set(key, value),
    );
    const svc = service();
    await runForTenant('before', () => svc.load(baseInput));
    await expect(
      runForTenant('after', () => svc.peekForCandidate(baseInput.corpId, baseInput.userId)),
    ).resolves.toBeNull();
    sponge.fetchSignupWorkOrders.mockResolvedValue({
      candidateName: '张三',
      total: 0,
      workOrders: [],
    });
    await expect(runForTenant('after', () => svc.load(baseInput))).resolves.toMatchObject({
      entries: [],
      fromCache: false,
    });
    await expect(
      runForTenant('before', () => svc.peekForCandidate(baseInput.corpId, baseInput.userId)),
    ).resolves.toMatchObject({
      entries: [expect.objectContaining({ workOrderId: supplierOrder.workOrderId })],
    });
  });

  it('缓存命中不打海绵；命中面试类关键词（bypassCache）时穿透', async () => {
    redis.get.mockResolvedValue({ entries: [], candidateName: '张三', fetchedAt: NOW - 1000 });

    const cached = await service().load(baseInput);
    expect(cached).toMatchObject({ status: 'ok', fromCache: true });
    expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'booking_snapshot', status: 'cache_hit' }),
    );

    const fresh = await service().load({ ...baseInput, bypassCache: true });
    expect(fresh).toMatchObject({ status: 'ok', fromCache: false });
    expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(1);
  });

  it.each([
    { cachedNames: ['张三'], currentNames: ['李四'], owned: false },
    { cachedNames: [], currentNames: ['张三'], owned: true },
    { cachedNames: ['张三'], currentNames: [], owned: false },
  ])(
    '缓存命中重新核验当前候选人姓名：$currentNames → $owned',
    async ({ cachedNames, currentNames, owned }) => {
      const svc = service();
      const fresh = await svc.load({ ...baseInput, knownCandidateNames: cachedNames });
      expect(fresh.status).toBe('ok');
      if (fresh.status !== 'ok') return;
      redis.get.mockResolvedValue(fresh);
      redis.setex.mockClear();
      sponge.fetchSignupWorkOrders.mockClear();

      const result = await svc.load({
        ...baseInput,
        userId: 'user-2',
        knownCandidateNames: currentNames,
        now: NOW + 60_000,
      });

      expect(result).toMatchObject({
        status: 'ok',
        fromCache: true,
        fetchedAt: NOW,
        entries: [expect.objectContaining({ ownedByCandidate: owned })],
      });
      expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
      expect(redis.setex).toHaveBeenCalledTimes(1);
      expect(redis.setex).toHaveBeenCalledWith(
        'booking:snapshot:candidate:corp-1:user-2',
        240,
        expect.objectContaining({
          entries: [expect.objectContaining({ ownedByCandidate: owned })],
        }),
      );
    },
  );

  it('账号没配 token → skipped_no_token 并落观测，不查海绵、不回退默认 token', async () => {
    hosting.resolveDulidayToken.mockResolvedValue(null);
    const result = await service().load(baseInput);
    expect(result).toEqual({ status: 'skipped_no_token' });
    expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'booking_snapshot',
        status: 'skipped_no_token',
        botImId: 'bot-1',
      }),
    );
  });

  it('没有 botImId 视同没配 token', async () => {
    const result = await service().load({ ...baseInput, botImId: undefined });
    expect(result).toEqual({ status: 'skipped_no_token' });
    expect(hosting.resolveDulidayToken).not.toHaveBeenCalled();
  });

  it('非候选人号段 → skipped_no_phone', async () => {
    await expect(service().load({ ...baseInput, phone: '10086' })).resolves.toEqual({
      status: 'skipped_no_phone',
    });
    expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
  });

  it('海绵查询失败 → failed（调用方回落指针路径），失败也落观测', async () => {
    sponge.fetchSignupWorkOrders.mockRejectedValue(new Error('海绵工单查询失败: 504'));
    const result = await service().load(baseInput);
    expect(result).toEqual({ status: 'failed', error: '海绵工单查询失败: 504' });
    expect(redis.setex).not.toHaveBeenCalled();
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'booking_snapshot', status: 'failed' }),
    );
  });

  describe('同账号连续失败熔断（进程内计数，多实例各自独立）', () => {
    const failing = () => {
      sponge.fetchSignupWorkOrders.mockRejectedValue(new Error('海绵工单查询失败: timeout'));
    };

    it('连续 3 次失败后开断：5 分钟内直接 failed（走指针回落）不打海绵，事件带 circuitOpen', async () => {
      failing();
      const svc = service();
      await svc.load(baseInput);
      await svc.load({ ...baseInput, now: NOW + 1000 });
      const third = await svc.load({ ...baseInput, now: NOW + 2000 });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(3);
      expect(third).toEqual({
        status: 'failed',
        error: '海绵工单查询失败: timeout',
        circuitOpen: true,
      });

      const blocked = await svc.load({ ...baseInput, now: NOW + 60_000 });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(3);
      expect(blocked).toEqual({ status: 'failed', error: 'circuit_open', circuitOpen: true });
      expect(tracer.emit).toHaveBeenLastCalledWith({
        type: 'booking_snapshot',
        status: 'failed',
        botImId: 'bot-1',
        circuitOpen: true,
      });
    });

    it('未达 3 次不开断，前两次失败事件不带 circuitOpen', async () => {
      failing();
      const svc = service();
      await svc.load(baseInput);
      const second = await svc.load({ ...baseInput, now: NOW + 1000 });
      expect(second).toEqual({ status: 'failed', error: '海绵工单查询失败: timeout' });
      expect(tracer.emit).not.toHaveBeenCalledWith(expect.objectContaining({ circuitOpen: true }));
      await svc.load({ ...baseInput, now: NOW + 2000 });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(3);
    });

    it('成功一次即清零连续失败计数', async () => {
      const svc = service();
      failing();
      await svc.load(baseInput);
      await svc.load({ ...baseInput, now: NOW + 1000 });
      sponge.fetchSignupWorkOrders.mockResolvedValue({ candidateName: '张三', workOrders: [] });
      await expect(svc.load({ ...baseInput, now: NOW + 2000 })).resolves.toMatchObject({
        status: 'ok',
      });
      failing();
      await svc.load({ ...baseInput, now: NOW + 3000 });
      await svc.load({ ...baseInput, now: NOW + 4000 });
      // 清零后只有 2 次失败：仍然打海绵
      await svc.load({ ...baseInput, now: NOW + 5000 });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(6);
    });

    it('5 分钟后半开：放行一次试探，成功即恢复，再失败立即重新开断', async () => {
      const svc = service();
      failing();
      await svc.load(baseInput);
      await svc.load({ ...baseInput, now: NOW + 1000 });
      await svc.load({ ...baseInput, now: NOW + 2000 });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(3);

      // 半开试探再失败 → 重新开断 5 分钟
      const reopenAt = NOW + 2000 + 5 * 60 * 1000 + 1;
      const probe = await svc.load({ ...baseInput, now: reopenAt });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(4);
      expect(probe).toMatchObject({ status: 'failed', circuitOpen: true });
      await svc.load({ ...baseInput, now: reopenAt + 1000 });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(4);

      // 再过 5 分钟半开，海绵恢复 → ok 并清零
      sponge.fetchSignupWorkOrders.mockResolvedValue({ candidateName: '张三', workOrders: [] });
      const recovered = await svc.load({ ...baseInput, now: reopenAt + 5 * 60 * 1000 + 1 });
      expect(recovered).toMatchObject({ status: 'ok', fromCache: false });
      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledTimes(5);
    });

    it('熔断按账号隔离：bot-1 开断不影响 bot-2', async () => {
      const svc = service();
      failing();
      await svc.load(baseInput);
      await svc.load({ ...baseInput, now: NOW + 1000 });
      await svc.load({ ...baseInput, now: NOW + 2000 });
      sponge.fetchSignupWorkOrders.mockResolvedValue({ candidateName: '张三', workOrders: [] });
      await expect(
        svc.load({ ...baseInput, botImId: 'bot-2', now: NOW + 3000 }),
      ).resolves.toMatchObject({
        status: 'ok',
      });
      await expect(svc.load({ ...baseInput, now: NOW + 3000 })).resolves.toMatchObject({
        error: 'circuit_open',
      });
    });

    it('缓存命中优先于熔断判断：开断中仍可读 5 分钟缓存', async () => {
      const svc = service();
      failing();
      await svc.load(baseInput);
      await svc.load({ ...baseInput, now: NOW + 1000 });
      await svc.load({ ...baseInput, now: NOW + 2000 });
      redis.get.mockResolvedValue({ entries: [], candidateName: '张三', fetchedAt: NOW });
      await expect(svc.load({ ...baseInput, now: NOW + 3000 })).resolves.toMatchObject({
        status: 'ok',
        fromCache: true,
      });
    });
  });

  it('缓存读写失败只降级，不影响查询结果', async () => {
    redis.get.mockRejectedValue(new Error('redis down'));
    redis.setex.mockRejectedValue(new Error('redis down'));
    const result = await service().load(baseInput);
    expect(result).toMatchObject({ status: 'ok', fromCache: false });
  });

  it('invalidate 同时删手机号缓存与候选人镜像', async () => {
    await service().invalidate({
      phone: '18271421690',
      botImId: 'bot-1',
      corpId: 'corp-1',
      userId: 'user-1',
    });
    expect(redis.del).toHaveBeenCalledWith(
      'booking:snapshot:bot-1:18271421690',
      'booking:snapshot:candidate:corp-1:user-1',
    );
    redis.del.mockClear();
    await service().invalidate({ phone: null, botImId: null });
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('peekForCandidate 只读镜像，不触发海绵查询', async () => {
    redis.get.mockResolvedValue({ entries: [], candidateName: null, fetchedAt: NOW });
    await expect(service().peekForCandidate('corp-1', 'user-1')).resolves.toMatchObject({
      fetchedAt: NOW,
    });
    expect(redis.get).toHaveBeenCalledWith('booking:snapshot:candidate:corp-1:user-1');
    expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
  });
});
