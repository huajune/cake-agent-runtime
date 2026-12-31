import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { REPLY_SEGMENT_PRECHECK_PENDING } from '@biz/action-execution/action-execution.types';
import { DesktopConnection } from '@channels/adapters/wecom-peashot/desktop-connection';
import { ArchiveCursor } from '@channels/adapters/wecom-peashot/archive-cursor';
import { ArchiveSync } from '@channels/adapters/wecom-peashot/archive-sync.service';
import { DesktopLedger } from '@channels/adapters/wecom-peashot/desktop-ledger';
import { businessTenant, runForTenant } from '@infra/supabase/business-tenant';
import { binding, directory, setup } from './desktop-session.fixture';
import { grant, sample } from './desktop.fixture';

jest.mock('@channels/adapters/wecom-peashot/avatar', () => ({ customerAvatar: async () => ({}) }));

async function connected() {
  const { command } = setup();
  const { msg, customer, archive } = sample();
  const row = {
    message_id: msg.messageId,
    upstream_msgid: msg.messageId,
    archive_seq: '3',
    chat_id: msg.chatId,
    im_contact_id: msg.imContactId,
    external_user_id: msg.externalUserId,
    timestamp: new Date(102).toISOString(),
    content: archive.at(-1).text.content,
    is_self: false,
    contact_type: 'PERSONAL_WECHAT',
    message_type: 'TEXT',
  };
  const pending = {
    select: () => pending,
    eq: () => pending,
    in: () => pending,
    not: () => pending,
    limit: () => pending,
    abortSignal: async () => ({ data: [] }),
  };
  const tail = jest.fn(async () => ({ data: [row] }));
  const permit = jest.fn(async () => ({ data: true }));
  const member = jest.fn(async () => ({ data: { id: binding.route.memberId } }));
  const membership = {
    ...pending,
    select: () => membership,
    eq: () => membership,
    abortSignal: () => membership,
    maybeSingle: member,
  };
  const client = {
    from: (table: string) => (table === 'tenant_members' ? membership : pending),
    rpc: (name: string) => ({ abortSignal: name === 'wecom_issue_permit' ? permit : tail }),
  };
  const read = jest.fn(async () => directory);
  const redis = { eval: jest.fn().mockResolvedValue(1) };
  const cursor = new ArchiveCursor(redis as never);
  const fresh = jest.spyOn(cursor, 'fresh').mockResolvedValue(true);
  const ledger = new DesktopLedger(
    { getSupabaseClient: () => client } as never,
    { read } as never,
    cursor,
    {
      api: async () => ({ customer: async () => customer, archiveConsentTime: async () => 1 }),
    } as never,
  );
  const current = jest.spyOn(ledger, 'current');
  jest.spyOn(ledger, 'heartbeat').mockResolvedValue(undefined);
  jest.spyOn(ledger, 'note').mockResolvedValue(undefined);
  const frames: Record<string, unknown>[] = [];
  const base = { ...grant, version: 4, sessionId: randomUUID() };
  const peer = new DesktopConnection(
    { send: (frame) => frames.push({ ...frame }), disconnect: () => peer.close() },
    binding,
    base.sessionId,
    ledger,
  );
  peer.receive({ ...base, type: 'device.register', mode: 'execute' });
  peer.receive({ ...base, type: 'device.heartbeat', loggedIn: true, paused: false });
  await jest.advanceTimersByTimeAsync(0);
  const send = () => runForTenant(grant.tenantId, () => peer.send(command)).catch((e) => e);
  const prepare = () =>
    peer.receive({
      ...base,
      type: 'task.prepared',
      externalRequestId: command.externalRequestId,
      dispatchAttemptId: command.attempt.dispatchAttemptId,
      draftMatches: true,
      targetMatches: true,
    });
  return {
    cursor,
    redis,
    command,
    fresh,
    current,
    permit,
    row,
    tail,
    frames,
    peer,
    send,
    base,
    prepare,
    member,
    read,
  };
}

const pendingCheck = {
  message: REPLY_SEGMENT_PRECHECK_PENDING,
  retryable: true,
  unknownResult: false,
};

describe('PeaShot 派单前存档追平', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    { stage: 0, name: '来信' },
    { stage: 1, name: '客户资料' },
    { stage: 2, name: '会话末尾' },
    { stage: 3, name: '最终放行' },
  ])('$name 检查遇到一秒的无关存档页，恢复后只派一次', async ({ stage }) => {
    const { fresh, frames, peer, send, command } = await connected();
    const started = Date.now();
    for (let i = 0; i < stage; i++) fresh.mockResolvedValueOnce(true);
    fresh.mockImplementation(async () => Date.now() - started >= 1000);
    const result = send();
    await jest.advanceTimersByTimeAsync(999);
    expect(frames.map((f) => f.type)).toEqual(['device.ready']);
    expect(fresh).toHaveBeenCalledTimes(stage + 4);
    await jest.advanceTimersByTimeAsync(1);
    expect(frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
    expect(frames[1]).toMatchObject({
      dispatchUntil: command.attempt.dispatchUntil,
      externalRequestId: command.externalRequestId,
      dispatchAttemptId: command.attempt.dispatchAttemptId,
    });
    expect(
      fresh.mock.calls.every(
        ([corp, rev]) => corp === grant.corpId && rev === binding.corp.revision,
      ),
    ).toBe(true);
    peer.close();
    await result;
  });

  it.each(['pause', 'interject', 'manual', 'revoked', 'behind', 'twice'])(
    '续发签发和派发边界 %s',
    async (mode) => {
      const a = await connected();
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
      a.command.attempt.index = 1;
      a.command.attempt.turn.recovery.replySegments = [a.command.text, a.command.text];
      if (mode === 'pause') a.command.attempt.recheck = async () => false;
      if (mode === 'interject' || mode === 'manual')
        a.tail.mockResolvedValueOnce({ data: [a.row] }).mockResolvedValue({
          data: [
            {
              ...a.row,
              archive_seq: '4',
              message_id: 'different',
              upstream_msgid: 'different',
              content: 'changed',
              is_self: mode === 'manual',
            },
            a.row,
          ],
        });
      if (mode === 'revoked')
        a.permit.mockImplementationOnce(async () => {
          a.current.mockRejectedValueOnce(new Error('revoked'));
          return { data: true };
        });
      if (mode === 'behind' || mode === 'twice') {
        for (let i = 0; i < 4; i++) a.fresh.mockResolvedValueOnce(true);
        a.fresh
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true)
          .mockResolvedValue(mode === 'behind');
      }
      const result = a.send();
      await jest.advanceTimersByTimeAsync(300);
      expect(a.permit).toHaveBeenCalledTimes(['revoked', 'behind'].includes(mode) ? 1 : 0);
      if (mode === 'behind') {
        expect(a.frames[1]).toMatchObject({ type: 'task.dispatch', permitId: expect.any(String) });
        expect(log).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'desktop_permit_timing',
            segment: 1,
            preissued: true,
            committed: true,
          }),
        );
      } else {
        expect(a.frames).toHaveLength(1);
        expect(await result).toMatchObject({ unknownResult: false, retryable: mode === 'twice' });
      }
      a.peer.close();
      await result;
    },
  );

  it('多次落后共享十二秒上限，未追平仍按未派发处理', async () => {
    const { fresh, frames, peer, send } = await connected();
    fresh.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
    const result = send();
    await jest.advanceTimersByTimeAsync(12000);
    await expect(result).resolves.toMatchObject(pendingCheck);
    expect(frames).toHaveLength(1);
    expect(fresh).toHaveBeenCalledTimes(49);
    peer.close();
  });

  it('短预算内复查 Redis 超时，迟到的追平结果不能派发', async () => {
    const { command, fresh, frames, peer, send } = await connected();
    command.attempt.dispatchUntil = new Date(Date.now() + 600).toISOString();
    let finish: (value: boolean) => void;
    fresh.mockResolvedValueOnce(false).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const result = send();
    await jest.advanceTimersByTimeAsync(600);
    await expect(result).resolves.toMatchObject(pendingCheck);
    expect(fresh).toHaveBeenCalledTimes(2);
    finish(true);
    await jest.advanceTimersByTimeAsync(1000);
    expect(frames).toHaveLength(1);
    peer.close();
  });

  it('最终放行前遇到新来信，追平后必须重读会话', async () => {
    const { fresh, frames, row, peer, send, tail } = await connected();
    fresh
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const result = send();
    await jest.advanceTimersByTimeAsync(100);
    row.message_id = 'in4';
    await jest.advanceTimersByTimeAsync(150);
    await expect(result).resolves.toMatchObject({ retryable: false, unknownResult: false });
    expect(tail).toHaveBeenCalledTimes(3);
    expect(frames).toHaveLength(1);
    peer.close();
  });

  it('追平期间撤权不放行，其他错误不重试', async () => {
    const { current, fresh, frames, peer, send } = await connected();
    fresh.mockResolvedValueOnce(false);
    const result = send();
    await jest.advanceTimersByTimeAsync(100);
    current.mockRejectedValue(new Error('desktop_membership_revoked'));
    await jest.advanceTimersByTimeAsync(150);
    await expect(result).resolves.toMatchObject({ retryable: false, unknownResult: false });
    expect(fresh).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(1);
    peer.close();
  });

  it('等待期间暂停立即停派，不再复查存档', async () => {
    const { fresh, frames, peer, send, base } = await connected();
    fresh.mockResolvedValueOnce(false);
    const result = send();
    await jest.advanceTimersByTimeAsync(100);
    peer.receive({ ...base, type: 'device.heartbeat', loggedIn: true, paused: true });
    await jest.advanceTimersByTimeAsync(150);
    await expect(result).resolves.toMatchObject({ retryable: false, unknownResult: false });
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
  });

  it('最终派单放行同时遇到权限拒绝和存档落后，立即停止且不得延后再派', async () => {
    const a = await connected();
    a.command.attempt.recheck = async () => false;
    a.fresh
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const result = a.send();
    await jest.advanceTimersByTimeAsync(0);
    await expect(result).resolves.toMatchObject({ retryable: false, unknownResult: false });
    expect(a.frames.map((f) => f.type)).toEqual(['device.ready']);
    expect(a.permit).not.toHaveBeenCalled();
    a.peer.close();
  });

  it.each([
    { gap: 0, totalMs: 600, archiveWaitMs: 0, checkMs: 400 },
    { gap: 2500, totalMs: 3100, archiveWaitMs: 2100, checkMs: 800 },
  ])(
    '模拟存档落后 $gap ms，独立计时并行检查、等待、签发和复核',
    async ({ gap, totalMs, archiveWaitMs, checkMs }) => {
      const a = await connected();
      const result = a.send();
      await jest.advanceTimersByTimeAsync(0);
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      a.read.mockImplementation(async () => {
        await wait(100);
        return directory;
      });
      a.member.mockImplementation(async () => {
        await wait(80);
        return { data: { id: binding.route.memberId } };
      });
      a.command.attempt.recheck = async () => {
        await wait(400);
        return true;
      };
      a.permit.mockImplementationOnce(async () => {
        await wait(100);
        return { data: true };
      });
      a.prepare();
      if (gap) {
        a.fresh.mockResolvedValue(false);
        await jest.advanceTimersByTimeAsync(gap);
        expect(a.permit).not.toHaveBeenCalled();
        a.redis.eval.mockResolvedValueOnce('r0');
        const lease = await a.cursor.acquire(binding.corp.corpId, binding.corp.revision);
        a.fresh.mockResolvedValue(true);
        await lease.commit('0', true);
        await lease.release();
      }
      await jest.advanceTimersByTimeAsync(totalMs - gap - 1);
      expect(a.frames).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(a.frames[2]?.type).toBe('task.commit');
      expect(log).toHaveBeenCalledWith({
        event: 'desktop_permit_timing',
        segment: a.command.attempt.index,
        committed: true,
        preissued: false,
        queueMs: 0,
        archiveWaitMs,
        checkMs,
        issueMs: 100,
        postCheckMs: 100,
        totalMs,
      });
      a.peer.close();
      await result;
    },
  );

  it('四项依赖各需 200 毫秒时许可检查只等 200 毫秒，签发后独立回源', async () => {
    const a = await connected();
    const result = a.send();
    await jest.advanceTimersByTimeAsync(0);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const delayed = <T>(value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), 200));
    const rpc = jest.fn(() => ({
      abortSignal: () => delayed({ data: directory }),
    }));
    const live = new WecomDirectoryService({ getSupabaseClient: () => ({ rpc }) } as never);
    a.read.mockImplementation(() => live.read());
    const policy = new ActionPermitService(
      { getChatPause: () => delayed({ paused: false }) } as never,
      { getAiReplyEnabled: () => delayed(true) } as never,
      { matchBlacklisted: () => delayed(false) } as never,
      {} as never,
      live,
    );
    a.command.attempt.recheck = async () =>
      (
        await policy.evaluate({
          action: 'reply',
          chatId: a.row.chat_id,
          botImId: grant.imBotId,
        })
      ).allowed;
    a.prepare();
    await jest.advanceTimersByTimeAsync(199);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(a.permit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(a.permit).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(a.frames).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(200);
    expect(a.frames[2]?.type).toBe('task.commit');
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'desktop_permit_timing',
        committed: true,
        checkMs: 200,
        postCheckMs: 200,
        totalMs: 400,
      }),
    );
    a.peer.close();
    await result;
  });
  it('同一段签发前后各读一次目录和成员，签发前在绑定租户内重查许可', async () => {
    const a = await connected();
    const result = a.send();
    await jest.advanceTimersByTimeAsync(0);
    a.read.mockClear();
    a.member.mockClear();
    const recheck = jest.fn(async () => businessTenant() === grant.tenantId);
    a.command.attempt.recheck = recheck;
    a.prepare();
    await jest.advanceTimersByTimeAsync(0);
    expect(a.read).toHaveBeenCalledTimes(2);
    expect(a.member).toHaveBeenCalledTimes(2);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(a.permit).toHaveBeenCalledTimes(1);
    expect(a.frames[2]?.type).toBe('task.commit');
    a.peer.close();
    await result;
  });

  it.each(['pause', 'member', 'disabled', 'rpc'] as const)(
    '签发阶段 %s 拒绝或断开时不签第二次',
    async (fault) => {
      const a = await connected();
      const result = a.send();
      await jest.advanceTimersByTimeAsync(0);
      if (fault === 'pause') {
        a.command.attempt.recheck = async () => {
          a.peer.receive({ ...a.base, type: 'device.heartbeat', loggedIn: true, paused: true });
          return true;
        };
      }
      if (fault === 'member') a.member.mockResolvedValueOnce({ data: null });
      if (fault === 'disabled')
        a.read.mockResolvedValueOnce(directory).mockResolvedValueOnce({
          ...directory,
          accounts: directory.accounts.map((row) => ({ ...row, hostingEnabled: false })),
        });
      if (fault === 'rpc') a.permit.mockRejectedValueOnce(new Error('lost response'));
      a.prepare();
      await jest.advanceTimersByTimeAsync(13000);
      await result;
      expect(a.permit).toHaveBeenCalledTimes(fault === 'pause' || fault === 'member' ? 0 : 1);
      expect(a.frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
    },
  );

  it('只由同一企业版本的空页提前唤醒，唤醒仍须复查 Redis 和本段权限', async () => {
    const a = await connected();
    const result = a.send();
    await jest.advanceTimersByTimeAsync(0);
    const { corpId, revision } = binding.corp;
    const checkpoint = async (corp: string, version: number, seq: string) => {
      a.redis.eval.mockResolvedValueOnce('r0');
      const lease = await a.cursor.acquire(corp, version);
      await lease.commit(seq, seq === '0');
      await lease.release();
      await jest.advanceTimersByTimeAsync(0);
    };
    const recheck = jest.fn(async () => true);
    a.command.attempt.recheck = recheck;
    a.fresh.mockClear().mockResolvedValue(false);
    a.prepare();
    await jest.advanceTimersByTimeAsync(25);
    await checkpoint('other', revision, '0');
    await checkpoint(corpId, revision + 1, '0');
    await checkpoint(corpId, revision, '1');
    expect(a.fresh).toHaveBeenCalledTimes(1);
    await checkpoint(corpId, revision, '0');
    expect(a.fresh).toHaveBeenCalledTimes(2);
    expect(a.permit).not.toHaveBeenCalled();
    a.fresh.mockResolvedValue(true);
    await jest.advanceTimersByTimeAsync(25);
    await checkpoint(corpId, revision, '0');
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(a.permit).toHaveBeenCalledTimes(1);
    expect(a.frames[2]?.type).toBe('task.commit');
    a.peer.close();
    await result;
  });

  it('存档追平时权限已撤销，不能复用等待前的通过结果', async () => {
    const a = await connected();
    const result = a.send();
    await jest.advanceTimersByTimeAsync(0);
    a.fresh.mockResolvedValueOnce(false);
    const recheck = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    a.command.attempt.recheck = recheck;
    a.prepare();
    await jest.advanceTimersByTimeAsync(250);
    await result;
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(a.permit).not.toHaveBeenCalled();
    expect(a.frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
  });

  it('许可前遇到瞬时落后先等追平再落库签发许可，持续未追平则不签发不锁账号', async () => {
    const a = await connected();
    const resA = a.send();
    await jest.advanceTimersByTimeAsync(0);
    expect(a.frames[1]?.type).toBe('task.dispatch');
    const started = Date.now();
    a.fresh.mockImplementation(async () => Date.now() - started >= 1000);
    a.peer.receive({
      ...a.base,
      type: 'task.prepared',
      externalRequestId: a.command.externalRequestId,
      dispatchAttemptId: a.command.attempt.dispatchAttemptId,
      draftMatches: true,
      targetMatches: true,
    });
    await jest.advanceTimersByTimeAsync(999);
    expect(a.permit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(a.permit).toHaveBeenCalledTimes(1);
    expect(a.frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch', 'task.commit']);
    a.peer.close();
    await resA;

    const b = await connected();
    const resB = b.send();
    await jest.advanceTimersByTimeAsync(0);
    b.fresh.mockResolvedValue(false);
    b.peer.receive({
      ...b.base,
      type: 'task.prepared',
      externalRequestId: b.command.externalRequestId,
      dispatchAttemptId: b.command.attempt.dispatchAttemptId,
      draftMatches: true,
      targetMatches: true,
    });
    await jest.advanceTimersByTimeAsync(12000);
    await expect(resB).resolves.toMatchObject({ retryable: false, unknownResult: false });
    expect(b.permit).not.toHaveBeenCalled();
    expect(b.frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
  });

  it('Disagree 会话预取资料异常不阻断同页已同意会话，已同意会话的预取异常照常上抛', async () => {
    const corp = {
      name: 'sample',
      corpId: 'corp-prefetch',
      credentialRef: 'key',
      archiveConnectionId: 'conn',
      revision: 1,
    };
    const account = {
      corpId: corp.corpId,
      employeeUserId: 'employee',
      imBotId: 'bot1',
      tenantId: 'org1',
      archiveVerified: true,
      channel: 'wecom-peashot',
      memberId: 'm1',
      memberActive: true,
      revision: 1,
    };
    const row = (n: number, from: string) => ({
      seq: String(n),
      msgid: 'm-' + n,
      from,
      tolist: ['employee'],
      roomid: '',
      action: 'send',
      msgtype: 'text',
      msgtime: 5000 + n,
      text: { content: 'hi' },
    });
    const runPage = async (failAgreed: boolean) => {
      const commits: string[] = [];
      let currentSeq = '10';
      const lease = {
        history: false,
        expired: false,
        get seq() {
          return currentSeq;
        },
        pace: async () => {},
        renew: async () => {},
        behind: async () => {},
        commit: async (next: string) => {
          currentSeq = next;
          commits.push(next);
        },
        failed: jest.fn(async () => {}),
        release: async () => {},
      };
      const gateway = { accept: jest.fn(async () => {}) };
      const sync = new ArchiveSync(
        { get: () => 'true' } as never,
        { read: async () => ({ corps: [corp], accounts: [account] }) } as never,
        { acquire: async () => lease, fresh: async () => true } as never,
        {
          employees: async () => new Set<string>(),
          page: async (_c: unknown, seq: string) => ({
            rows: seq === '10' ? [row(11, 'refused'), row(12, 'agreed')] : [],
            revision: 'r1',
            excludedEmployees: [],
          }),
          archiveProfile: async (_c: unknown, q: { externalUserId: string }) => {
            if (q.externalUserId === 'refused' || (failAgreed && q.externalUserId === 'agreed'))
              throw new Error('wecom_customer_unverified');
            return {
              external_contact: {
                type: 1,
                avatar: 'https://p.qlogo.cn/demo',
                name: 'ok',
                external_userid: q.externalUserId,
              },
              follow_user: [{ userid: 'employee' }],
            };
          },
          api: async () => ({
            archiveGrants: async (qs: { chatId: string; externalUserId: string }[]) =>
              new Map(qs.map((q) => [q.chatId, q.externalUserId === 'refused' ? null : 1000])),
          }),
          verifyRevision: async () => {},
        } as never,
        gateway as never,
      );
      await sync.wake(corp);
      return { commits, accepted: gateway.accept.mock.calls.length, failed: lease.failed };
    };
    const ok = await runPage(false);
    expect(ok.commits).toEqual(['12', '12']);
    expect(ok.accepted).toBe(1);
    expect(ok.failed).not.toHaveBeenCalled();

    const failed = await runPage(true);
    expect(failed.commits).toEqual([]);
    expect(failed.accepted).toBe(0);
    expect(failed.failed).toHaveBeenCalledTimes(1);
  });

  it('派单尾段核验每次实时查询官方存档同意状态，客户撤销同意后下一段立即拒绝', async () => {
    const { msg, archive } = sample();
    const row = {
      message_id: msg.messageId,
      upstream_msgid: msg.messageId,
      archive_seq: '3',
      chat_id: msg.chatId,
      im_contact_id: msg.imContactId,
      external_user_id: msg.externalUserId,
      timestamp: new Date(102).toISOString(),
      content: archive.at(-1).text.content,
      is_self: false,
      contact_type: 'PERSONAL_WECHAT',
      message_type: 'TEXT',
    };
    const consent = jest
      .fn<Promise<number>, []>()
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error('archive_consent_missing'));
    const membership = {
      select: () => membership,
      eq: () => membership,
      abortSignal: () => membership,
      maybeSingle: async () => ({ data: { id: binding.route.memberId } }),
    };
    const ledger = new DesktopLedger(
      {
        getSupabaseClient: () => ({
          from: () => membership,
          rpc: () => ({ abortSignal: async () => ({ data: [row] }) }),
        }),
      } as never,
      { read: async () => directory } as never,
      new ArchiveCursor({ eval: jest.fn().mockResolvedValue(1) } as never),
      { api: async () => ({ archiveConsentTime: consent }) } as never,
    );
    const reader = ledger.reader(binding);
    const query = {
      ...grant,
      chatId: msg.chatId,
      imContactId: msg.imContactId,
      externalUserId: msg.externalUserId,
    };
    await expect(reader.tail(query, 5)).resolves.toHaveLength(1);
    await expect(reader.tail(query, 5)).rejects.toThrow('archive_consent_missing');
    expect(consent).toHaveBeenCalledTimes(2);
  });
});
