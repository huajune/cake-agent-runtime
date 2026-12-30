import { randomUUID } from 'node:crypto';
import { REPLY_SEGMENT_PRECHECK_PENDING } from '@biz/action-execution/action-execution.types';
import { DesktopConnection } from '@channels/adapters/wecom-peashot/desktop-connection';
import { DesktopLedger } from '@channels/adapters/wecom-peashot/desktop-ledger';
import { runForTenant } from '@infra/supabase/business-tenant';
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
  const client = { from: () => pending, rpc: () => ({ abortSignal: tail }) };
  const fresh = jest.fn(async (_corp: string, _revision: number) => true);
  const ledger = new DesktopLedger(
    { getSupabaseClient: () => client } as never,
    { read: async () => directory } as never,
    { fresh } as never,
    {
      api: async () => ({ customer: async () => customer, archiveConsentTime: async () => 1 }),
    } as never,
  );
  const current = jest.spyOn(ledger, 'current').mockResolvedValue(undefined);
  jest.spyOn(ledger, 'heartbeat').mockResolvedValue(undefined);
  jest.spyOn(ledger, 'note').mockResolvedValue(undefined);
  const permit = jest.spyOn(ledger, 'permit').mockResolvedValue(undefined);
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
  return { command, fresh, current, permit, row, tail, frames, peer, send, base };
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

  it('多次落后共享四秒上限，未追平仍按未派发处理', async () => {
    const { fresh, frames, peer, send } = await connected();
    fresh.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
    const result = send();
    await jest.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toMatchObject(pendingCheck);
    expect(frames).toHaveLength(1);
    expect(fresh).toHaveBeenCalledTimes(17);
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

  it('已追平立即派发，派发之后的许可检查失败不等待、不重发', async () => {
    const { command, fresh, frames, permit, peer, send, base } = await connected();
    const result = send();
    await jest.advanceTimersByTimeAsync(0);
    expect(frames[1]?.type).toBe('task.dispatch');
    fresh.mockResolvedValue(false);
    peer.receive({
      ...base,
      type: 'task.prepared',
      externalRequestId: command.externalRequestId,
      dispatchAttemptId: command.attempt.dispatchAttemptId,
      draftMatches: true,
      targetMatches: true,
    });
    await jest.advanceTimersByTimeAsync(0);
    await expect(result).resolves.toMatchObject({ retryable: false, unknownResult: false });
    expect(permit).toHaveBeenCalledTimes(1);
    expect(fresh).toHaveBeenCalledTimes(5);
    expect(frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
  });
});
