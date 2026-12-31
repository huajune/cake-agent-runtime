import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { ArchiveCursor } from '@channels/adapters/wecom-peashot/archive-cursor';
import { ArchiveSync } from '@channels/adapters/wecom-peashot/archive-sync.service';
import type { RedisService } from '@infra/redis/redis.service';
import type { WecomAccount, WecomCorp } from '@/types/wecom-channel';

// 只允许本轮专用回环端口。所有键都加随机命名空间。
const port = Number(process.env.TEST_WECOM_REDIS_PORT);
(port ? describe : describe.skip)('archive checkpoint on isolated local Redis', () => {
  const prefix = 'fixture-' + randomUUID() + ':';
  let client: Redis;
  let cursor: ArchiveCursor;
  const redis = {
    eval: (script: string, keys: string[], args: string[]) =>
      client.eval(script, keys.length, ...keys.map((k) => prefix + k), ...args),
  };
  const key = (c: string) => prefix + 'wecom:archive:seq:{' + c + '}';
  beforeAll(async () => {
    client = new Redis(port, '127.0.0.1', {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      lazyConnect: true,
    });
    await client.connect();
    cursor = new ArchiveCursor(redis as unknown as RedisService);
  });
  afterAll(async () => {
    if (client.status === 'ready') {
      const keys = await client.keys(prefix + '*');
      if (keys.length) await client.del(...keys);
    }
    client.disconnect();
  });
  it('关闭服务后拒绝新的唤醒，读取中的空页不能推进游标', async () => {
    const corp = {
      name: 'sample',
      corpId: 'read-end',
      credentialRef: 'key',
      archiveConnectionId: 'conn',
      revision: 1,
    };
    let started!: () => void, release!: () => void;
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const page = jest.fn(async () => {
      started();
      await wait;
      return { rows: [], revision: 'r', excludedEmployees: [] };
    });
    const reader = new ArchiveSync(
      { get: () => 'true' } as never,
      {
        archiveAnchor: async () => null,
        read: async () => ({ corps: [corp], accounts: [] }),
      } as never,
      cursor,
      { page, verifyRevision: async () => {} } as never,
      {} as never,
    );
    const running = reader.wake(corp);
    await active;
    const drained = reader.onModuleDestroy();
    release();
    await Promise.all([running, drained]);
    await reader.wake(corp);
    expect(page).toHaveBeenCalledTimes(1);
    expect(await cursor.fresh(corp.corpId)).toBe(false);
    expect(await client.get(key(corp.corpId))).toBeNull();
  });
  it('separates readers, fences a stale lease and bootstraps again after seq loss', async () => {
    const a = await cursor.acquire('a');
    const b = await cursor.acquire('b');
    expect(a.history && b.history).toBe(true);
    expect(await cursor.acquire('a')).toBeUndefined();
    const seq = '18446744073709551614';
    await a.commit(seq, false);
    await a.release();
    const continuation = await cursor.acquire('a');
    expect(continuation.seq).toBe(seq);
    expect(continuation.history).toBe(true);
    await continuation.commit(seq, true);
    await continuation.release();
    expect(await cursor.fresh('a')).toBe(true);
    expect(await client.ttl(key('a'))).toBe(-1);
    const next = await cursor.acquire('a');
    await next.behind();
    expect(await cursor.fresh('a')).toBe(false);
    expect(next.history).toBe(false);
    await client.del(prefix + 'wecom:archive:lease:{a}');
    const other = await cursor.acquire('a');
    await expect(next.commit('18446744073709551615', false)).rejects.toThrow('lease_lost');
    await other.release();
    await client.del(key('a'));
    expect(await cursor.fresh('a')).toBe(false);
    expect((await cursor.acquire('a')).history).toBe(true);
    await b.commit('23', false);
    await b.commit('23', true);
    await b.release();
    expect(await client.get(key('b'))).toBe('23');
  });
  it.each(['empty', 'past', 'mismatch', 'covered'])('遗失进度后重建窗口 %s', async (scenario) => {
    const id = 'loss-' + scenario;
    const c = {
      name: 'sample',
      corpId: id,
      credentialRef: 'key',
      archiveConnectionId: 'conn-' + id,
      revision: 1,
    };
    const row = (seq: string, msgid: string) => ({
      msgid,
      seq,
      roomid: 'group',
      action: 'send',
      msgtime: 1,
      from: 'demo',
      msgtype: 'image',
    });
    const anchor = { seq: '19', msgid: 'original' };
    const directory = {
      archiveAnchor: async () => anchor,
      read: async () => ({ corps: [c], accounts: [] }),
    };
    const page = jest.fn(async (_c: unknown, seq: string) => {
      const rows =
        seq === '0'
          ? [row('7', 'first')]
          : seq !== '7' || scenario === 'empty'
            ? []
            : scenario === 'past'
              ? [row('27', 'later')]
              : [row('19', scenario === 'covered' ? 'original' : 'other'), row('34', 'later')];
      return { rows, revision: 'r', excludedEmployees: [] };
    });
    const gateway = { accept: jest.fn() };
    const reader = new ArchiveSync(
      { get: () => 'true' } as never,
      directory as never,
      cursor,
      { page, verifyRevision: async () => {} } as never,
      gateway as never,
    );
    await reader.wake(c);
    expect(await cursor.fresh(id)).toBe(scenario === 'covered');
    expect(await client.get(key(id))).toBe(scenario === 'covered' ? '34' : '7');
    expect(await client.exists(prefix + 'wecom:archive:anchor:{' + id + '}')).toBe(
      scenario === 'covered' ? 0 : 1,
    );
    expect(gateway.accept).not.toHaveBeenCalled();
    if (scenario !== 'covered') {
      await reader.wake(c);
      expect(page).toHaveBeenCalledTimes(2);
    }
    await reader.onModuleDestroy();
  });

  it('命中旧记录后租约丢失不清锚点，空页与旧主体版本均不能授予执行权', async () => {
    const corp = 'covered-restart';
    const anchor = { seq: '18', msgid: 'proof' };
    const first = await cursor.acquire(corp, 3);
    await first.anchor(async () => anchor);
    await first.commit('9', false);
    await first.release();
    await expect(first.commit('20', false, anchor)).rejects.toThrow('lease_lost');
    const restart = await cursor.acquire(corp, 3);
    expect(await restart.anchor(async () => null)).toEqual(anchor);
    await expect(restart.commit('9', true)).rejects.toThrow('lease_lost');
    await expect(restart.commit('20', false, { ...anchor, msgid: 'wrong' })).rejects.toThrow(
      'lease_lost',
    );
    expect(await client.get(key(corp))).toBe('9');
    await restart.commit('20', false, anchor);
    await restart.commit('20', true);
    expect(await cursor.fresh(corp, 3)).toBe(true);
    expect(await cursor.fresh(corp, 4)).toBe(false);
    await restart.release();
  });

  it('重启从最后整页恢复，拒绝重叠、无授权、不明归属与读取中撤权', async () => {
    const c = {
      name: 'restart',
      corpId: 'restart',
      archiveConnectionId: 'conn-restart',
      credentialRef: 'key',
      revision: 1,
    };
    const a = {
      corpId: c.corpId,
      employeeUserId: 'hr01',
      imBotId: 'b',
      tenantId: 'org',
      archiveVerified: true,
      channel: 'wecom-peashot',
      memberId: 'fixture',
      memberActive: true,
    };
    const directory = {
      archiveAnchor: async () => null,
      read: async () => ({ corps: [c], accounts: [a] }),
    };
    const row = {
      action: 'send',
      from: 'ext',
      tolist: ['hr01'],
      roomid: '',
      msgtype: 'text',
      msgtime: 5000,
      text: { content: 'sample' },
    };
    const next = { ...row, seq: '12', msgid: 'second' };
    const seen: string[] = [];
    let fault = 'overlap';
    const gateway = { accept: jest.fn(async () => {}) };
    const source = {
      employees: async () => new Set<string>(),
      page: async (_c: unknown, seq: string) => {
        seen.push(seq);
        const batch = { revision: 'r', excludedEmployees: [] };
        if (seq === '12') return { ...batch, rows: [] };
        if (fault === 'overlap')
          return { ...batch, rows: [{ ...row, seq: '11', msgid: 'previous' }, next] };
        if (fault === 'owner') return { ...batch, rows: [{ ...next, tolist: ['unknown'] }] };
        if (fault === 'revoke') c.credentialRef = '';
        return { ...batch, rows: [next] };
      },
      verifyRevision: async () => {
        if (fault === 'rotation') throw new Error('archive_credentials_changed');
      },
      archiveProfile: async () => (await (await source.api()).profile()).detail,
      api: async () => ({
        archiveGrants: async (qs: { chatId: string }[]) =>
          new Map(qs.map((q) => [q.chatId, fault === 'consent' ? 6000 : 1000])),
        profile: async () => ({
          detail: {
            external_contact: {
              external_userid: 'ext',
              type: 1,
              name: 'fixture',
              avatar: 'https://example.invalid/avatar',
            },
            follow_user: [{ userid: 'hr01' }],
          },
        }),
      }),
    };
    const first = await cursor.acquire(c.corpId);
    await first.commit('11', false);
    await first.commit('11', true);
    await first.release();
    for (const mode of ['overlap', 'owner', 'consent', 'revoke', 'rotation', 'restarted']) {
      fault = mode;
      c.credentialRef = 'key';
      const reader = new ArchiveSync(
        { get: () => 'true' } as never,
        directory as never,
        cursor,
        source as never,
        gateway as never,
      );
      await reader.wake(c);
      await reader.onModuleDestroy();
      if (mode !== 'restarted') {
        expect(gateway.accept).not.toHaveBeenCalled();
        expect(await client.get(key(c.corpId))).toBe('11');
        expect(await cursor.fresh(c.corpId)).toBe(false);
        await client.del(prefix + 'wecom:archive:retry:{restart}');
      }
    }
    expect(seen).toEqual(['11', '11', '11', '11', '11', '11', '12']);
    expect(gateway.accept).toHaveBeenCalledTimes(1);
    expect(await client.get(key(c.corpId))).toBe('12');
    expect(await cursor.fresh(c.corpId)).toBe(true);
  });
  it.each([false, true])(
    'polls with callback=%s, holds a failed page and does not skip or duplicate an input',
    async (notify) => {
      const id = notify ? 'north' : 'south';
      const c = {
        corpId: id,
        credentialRef: 'key',
        archiveConnectionId: 'conn-' + id,
        revision: 1,
      } as WecomCorp;
      const a = {
        corpId: id,
        employeeUserId: 'hr01',
        imBotId: 'b',
        tenantId: 'org',
        archiveVerified: true,
        channel: 'wecom-peashot',
        memberId: 'fixture',
        memberActive: true,
      } as WecomAccount;
      const directory = {
        archiveAnchor: async () => null,
        read: async () => ({ corps: [c], accounts: [a] }),
      };
      let fail = true,
        active = 0,
        peak = 0,
        live = false;
      const stream = [1, 2, 3].map((i) => ({
        seq: String(i),
        msgid: 'id' + i,
        action: 'send',
        from: 'ext',
        tolist: ['hr01'],
        roomid: '',
        msgtype: 'text',
        msgtime: 1000 + i,
        text: { content: 'demo' + i },
      }));
      const page = jest.fn(async (_org: unknown, seq: string) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setImmediate(r));
        active--;
        return {
          rows: stream.slice(Number(seq), live ? 3 : 1),
          revision: 'r',
          excludedEmployees: [],
        };
      });
      const source = {
        employees: async () => new Set<string>(),
        page,
        verifyRevision: async () => {},
        archiveProfile: async () => (await (await source.api()).profile()).detail,
        api: async () => ({
          archiveGrants: async (qs: { chatId: string }[]) => new Map(qs.map((q) => [q.chatId, 1])),
          profile: async () => ({
            detail: {
              external_contact: {
                external_userid: 'ext',
                name: 'Test',
                type: 1,
                avatar: 'https://example.invalid/avatar',
              },
              follow_user: [{ userid: 'hr01' }],
            },
          }),
        }),
      };
      const saved = new Set<string>(),
        queued = new Set<string>();
      const gateway = {
        accept: async (m: {
          messageId: string;
          archive: { seq: string; historyOnly: boolean };
        }) => {
          saved.add(m.messageId);
          if (fail && m.archive.seq === '3') throw new Error('crash after insert');
          if (!m.archive.historyOnly) queued.add(m.messageId);
        },
      };
      const sync = new ArchiveSync(
        { get: () => 'true' } as never,
        directory as never,
        cursor,
        source as never,
        gateway as never,
      );
      const run = async () => {
        await sync.tick();
        await Promise.all(Array.from({ length: notify ? 5 : 1 }, () => sync.wake(c)));
      };
      await run();
      expect(queued.size).toBe(0);
      expect(await client.get(key(id))).toBe('1');
      live = true;
      await run();
      expect(await client.get(key(id))).toBe('1');
      expect(queued.size).toBe(1);
      const attempts = page.mock.calls.length;
      await run();
      expect(page.mock.calls).toHaveLength(attempts);
      await client.del(prefix + 'wecom:archive:retry:{' + id + '}');
      fail = false;
      await run();
      expect(await client.get(key(id))).toBe('3');
      expect([saved.size, queued.size, peak, page.mock.calls.length]).toEqual([3, 2, 1, 5]);
      await sync.onModuleDestroy();
      await run();
      expect(page).toHaveBeenCalledTimes(5);
    },
  );
  it('超过五天未追平保留原 seq，重启不能用空页重获执行权', async () => {
    const id = 'expired';
    const a = await cursor.acquire(id);
    await a.commit('21', false);
    await a.commit('21', true);
    await a.release();
    await client.set(
      prefix + 'wecom:archive:initialized:{expired}',
      String(Date.now() - 432000001),
    );
    const expired = await cursor.acquire(id);
    expect(expired.expired).toBe(true);
    await expect(expired.commit('21', true)).rejects.toThrow('archive_window');
    await expired.release();
    expect(await client.get(key(id))).toBe('21');
    expect(await cursor.fresh(id)).toBe(false);
  });

  it('混合页提交 104，下一页全过滤仍提交 108，仅真实空页追平，明确拒绝不下载资料', async () => {
    const id = 'mixed';
    const c = {
      name: 'mixed',
      corpId: id,
      credentialRef: 'key',
      archiveConnectionId: 'conn',
      revision: 1,
    };
    const a = {
      corpId: id,
      employeeUserId: 'employee',
      imBotId: 'b',
      tenantId: 'org',
      archiveVerified: true,
      channel: 'wecom-peashot',
      memberId: 'fixture',
      memberActive: true,
      revision: 1,
    };
    const one = await cursor.acquire(id);
    await one.commit('100', false);
    await one.commit('100', true);
    await one.release();
    const other = (employeeUserId: string, channel: string) => ({
      ...a,
      employeeUserId,
      imBotId: employeeUserId,
      channel,
      memberId: undefined,
      memberActive: false,
    });
    const directory = {
      read: async () => ({
        corps: [c],
        accounts: [
          a,
          other('A', 'wecom-stride'),
          other('C', 'wecom-stride'),
          other('E', 'wecom-peashot'),
        ],
      }),
    };
    const row = (n: number, from = 'external', to = 'employee', roomid = '') => ({
      seq: String(n),
      msgid: 'id' + n,
      from,
      tolist: [to],
      roomid,
      action: 'send',
      msgtype: 'text',
      msgtime: 5000 + n,
      text: { content: 'fixture' },
    });
    const first = [
      row(101),
      row(102, 'other', 'A'),
      row(103, 'C', 'other'),
      row(104, 'other', 'E'),
    ];
    const second = [
      row(105, 'declined'),
      { ...row(106, 'declined'), msgtype: 'disagree' },
      row(107, 'excluded', 'employee'),
      row(108, 'ext', 'excluded'),
    ];
    const seen: string[] = [];
    const archiveGrants = jest.fn(
      async (q: { chatId: string; externalUserId: string }[]) =>
        new Map(q.map((p) => [p.chatId, p.externalUserId === 'declined' ? null : 1000])),
    );
    const profile = jest.fn(async (q: { employeeUserId: string; externalUserId: string }) => ({
      detail: {
        external_contact: {
          type: 1,
          avatar: 'https://p.qlogo.cn/demo',
          name: 'test',
          external_userid: q.externalUserId,
        },
        follow_user: [{ userid: q.employeeUserId }],
      },
    }));
    const source = {
      employees: async () => new Set<string>(),
      page: async (_corp: unknown, seq: string) => {
        const rows = seq === '100' ? first : seq === '104' ? second : [];
        seen.push(seq);
        return { rows, revision: 'r', excludedEmployees: ['excluded'] };
      },
      archiveProfile: async (_c: unknown, q: Parameters<typeof profile>[0]) =>
        (await profile(q)).detail,
      api: async (_c: unknown, q: Parameters<typeof profile>[0]) => ({
        archiveGrants,
        profile: () => profile(q),
      }),
      verifyRevision: async () => {},
    };
    const gateway = { accept: jest.fn() };
    const reader = new ArchiveSync(
      { get: () => 'true' } as never,
      directory as never,
      cursor,
      source as never,
      gateway as never,
    );
    await reader.wake(c);
    expect(seen).toEqual(['100', '104', '108']);
    expect(await client.get(key(id))).toBe('108');
    expect(await cursor.fresh(id)).toBe(true);
    expect(archiveGrants.mock.calls.map(([q]) => q.length)).toEqual([4, 1]);
    expect(profile).toHaveBeenCalledTimes(4);
    expect(gateway.accept).toHaveBeenCalledTimes(4);
    expect(gateway.accept.mock.calls[0][0].archive).toMatchObject({
      seq: '101',
      historyOnly: false,
    });
    await reader.onModuleDestroy();
  });

  it('非空无关存档页保留原剩余新鲜度 TTL，不会在未追平时不断续期', async () => {
    const id = 'keep-ttl';
    const freshKey = prefix + 'wecom:archive:fresh:{' + id + '}';
    const one = await cursor.acquire(id);
    await one.commit('50', false);
    await one.commit('50', true);
    await one.release();
    await client.pexpire(freshKey, 3000);
    const beforeTtl = await client.pttl(freshKey);
    expect(beforeTtl).toBeGreaterThan(0);
    expect(beforeTtl).toBeLessThanOrEqual(3000);
    const two = await cursor.acquire(id);
    await two.commit('55', false, undefined, true);
    await two.release();
    const afterTtl = await client.pttl(freshKey);
    expect(afterTtl).toBeGreaterThan(0);
    expect(afterTtl).toBeLessThanOrEqual(beforeTtl);
    expect(await client.get(freshKey)).toBe('55/1');
  });

  it('Disagree 会话的客户资料预取失败不阻塞同页其他已同意会话提交', async () => {
    const id = 'disagree-prefetch';
    const c = {
      name: 'disagree-prefetch',
      corpId: id,
      credentialRef: 'key',
      archiveConnectionId: 'conn',
      revision: 1,
    };
    const a = {
      corpId: id,
      employeeUserId: 'employee',
      imBotId: 'b',
      tenantId: 'org',
      archiveVerified: true,
      channel: 'wecom-peashot',
      memberId: 'fixture',
      memberActive: true,
      revision: 1,
    };
    const one = await cursor.acquire(id);
    await one.commit('200', false);
    await one.commit('200', true);
    await one.release();
    const row = (n: number, from: string) => ({
      seq: String(n),
      msgid: 'dp-' + n,
      from,
      tolist: ['employee'],
      roomid: '',
      action: 'send',
      msgtype: 'text',
      msgtime: 5000 + n,
      text: { content: 'fixture' },
    });
    const archiveGrants = jest.fn(
      async (q: { chatId: string; externalUserId: string }[]) =>
        new Map(q.map((p) => [p.chatId, p.externalUserId === 'refused' ? null : 1000])),
    );
    const archiveProfile = jest.fn(async (_c: unknown, q: { externalUserId: string }) => {
      if (q.externalUserId === 'refused') throw new Error('wecom_customer_unverified');
      return {
        external_contact: {
          type: 1,
          avatar: 'https://p.qlogo.cn/demo',
          name: 'test',
          external_userid: q.externalUserId,
        },
        follow_user: [{ userid: 'employee' }],
      };
    });
    const source = {
      employees: async () => new Set<string>(),
      page: async (_corp: unknown, seq: string) => ({
        rows: seq === '200' ? [row(201, 'refused'), row(202, 'agreed')] : [],
        revision: 'r',
        excludedEmployees: [],
      }),
      archiveProfile,
      api: async () => ({ archiveGrants }),
      verifyRevision: async () => {},
    };
    const gateway = { accept: jest.fn() };
    const reader = new ArchiveSync(
      { get: () => 'true' } as never,
      { read: async () => ({ corps: [c], accounts: [a] }) } as never,
      cursor,
      source as never,
      gateway as never,
    );
    await reader.wake(c);
    expect(await client.get(key(id))).toBe('202');
    expect(await cursor.fresh(id)).toBe(true);
    expect(gateway.accept).toHaveBeenCalledTimes(1);
    expect(gateway.accept.mock.calls[0][0].archive.seq).toBe('202');
    await reader.onModuleDestroy();
  });
});
