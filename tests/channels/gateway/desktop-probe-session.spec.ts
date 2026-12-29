import { randomUUID } from 'node:crypto';
import { DesktopProbeSession } from '@channels/adapters/wecom-peashot/desktop-probe-session';
import { runForTenant } from '@infra/supabase/business-tenant';
import { grant, sample, scope, turn, reg, segment } from './desktop.fixture';

const beat = {
  type: 'device.heartbeat',
  sessionId: reg.sessionId,
  pending: 0,
  paused: false,
  testSendConsumed: false,
};
const replyTurn = { ...turn, logicalTurnId: 'turn-probe' };
function setup() {
  const { reader, msg } = sample();
  const disconnect = jest.fn();
  const send = jest.fn<void, [object]>();
  const device = new DesktopProbeSession({ send, disconnect }, grant, reader);
  const part = segment();
  const probe = (input = part) =>
    runForTenant(scope.tenantId, () => device.probe(replyTurn, msg, input));
  const register = (): void => {
    device.receive(reg);
    device.receive(beat);
  };
  const result = {
    type: 'task.result',
    sessionId: reg.sessionId,
    externalRequestId: part.externalRequestId,
    dispatchAttemptId: part.dispatchAttemptId,
    outcome: 'not_sent',
    reason: 'dry_run',
    draftTouched: false,
  };
  return {
    device,
    reader,
    send,
    disconnect,
    probe,
    register,
    part,
    result,
    dispatched: () =>
      new Promise<void>((resolve) => {
        send.mockImplementationOnce(() => resolve());
      }),
  };
}

describe('Cake 的 PeaShot WSS v3 会话', () => {
  afterEach(() => {
    jest.useRealTimers();
  });
  it('必须先注册并有空闲心跳，核对同一请求和尝试，不能并发占用', async () => {
    const { device, probe, send, part, result, dispatched } = setup();
    await expect(probe()).rejects.toThrow('desktop_not_ready');
    device.receive(reg);
    expect(send).toHaveBeenCalledWith({
      ...scope,
      type: 'device.ready',
      sessionId: reg.sessionId,
      version: 3,
    });
    await expect(probe()).rejects.toThrow('desktop_not_ready');
    device.receive({ ...beat, pending: 1 });
    expect(device.ready).toBe(false);
    device.receive(beat);
    const sent = dispatched();
    const outcome = probe();
    expect(device.ready).toBe(false);
    await expect(probe(segment())).rejects.toThrow('desktop_not_ready');
    await sent;
    expect(send).toHaveBeenLastCalledWith({
      type: 'task.dispatch',
      sessionId: reg.sessionId,
      task: expect.objectContaining({
        ...scope,
        ...part,
        logicalTurnId: replyTurn.logicalTurnId,
        chatId: turn.chatId,
        type: 'wecom.send_text',
      }),
    });
    expect(JSON.stringify(send.mock.calls)).not.toMatch(
      /private-token|https:\/\/|employeeUserId|avatarBytes/,
    );
    device.receive(result);
    await expect(outcome).resolves.toEqual({
      outcome: 'not_sent',
      reason: 'dry_run',
      draftTouched: false,
    });
    for (const retry of [
      { ...segment(), index: 1, externalRequestId: part.externalRequestId },
      { ...segment(), index: 1, dispatchAttemptId: part.dispatchAttemptId },
      segment(),
    ])
      await expect(probe(retry)).rejects.toThrow('desktop_duplicate');
    expect(send).toHaveBeenCalledTimes(2);
    expect(device.ready).toBe(true);
    device.close();
  });
  it.each([
    { version: 1 },
    { mode: 'test-send' },
    { tenantId: 'wrong' },
    { connectionId: 'other' },
    { corpId: 'other' },
    { deviceId: 'other' },
    { imBotId: 'other' },
    { type: 'task.prepared' },
  ])('不通过错误范围、模式和协议 %p', (patch) => {
    const { device, disconnect, send } = setup();
    device.receive({ ...reg, ...patch });
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(device.ready).toBe(false);
  });
  it.each([
    { sessionId: randomUUID() },
    { externalRequestId: 'other' },
    { dispatchAttemptId: 'other' },
    { draftTouched: true },
    { outcome: 'ui_observed' },
    { type: 'task.prepared' },
    { type: 'task.commit' },
    { type: 'task.progress' },
    { unexpected: 'do not pass' },
  ])('错配或有副作用的回执会断开且不能产生提交许可 %p', async (patch) => {
    const { device, probe, register, dispatched, disconnect, result, send } = setup();
    register();
    const sent = dispatched();
    const outcome = probe();
    await sent;
    device.receive({ ...result, ...patch });
    await expect(outcome).rejects.toThrow('desktop_disconnected');
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('校验失败、重复回执均不能算成功观测', async () => {
    const { device, probe, register, dispatched, result } = setup();
    register();
    const sent = dispatched();
    const outcome = probe();
    await sent;
    device.receive({ ...result, reason: 'avatar_mismatch' });
    await expect(outcome).rejects.toThrow('desktop_identity_unverified');
    device.receive(result);
    expect(device.ready).toBe(false);
  });
  it('拒绝过期、过远的期限和无关字段，保持会话可用', async () => {
    const { device, register, probe, part, send } = setup();
    register();
    for (const offset of [-1, 62000])
      await expect(
        probe({ ...part, dispatchUntil: new Date(Date.now() + offset).toISOString() }),
      ).rejects.toThrow('invalid_desktop_deadline');
    await expect(probe({ ...part, index: -1 })).rejects.toThrow('invalid_desktop_probe');
    await expect(probe({ ...part, text: ' ' })).rejects.toThrow('invalid_desktop_probe');
    expect(device.ready).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    device.close();
  });
  it('查资料时断开，服务端不能再把任务写到旧连接', async () => {
    const { device, register, probe, send, reader } = setup();
    register();
    let release: () => void;
    const pending = new Promise<void>((done) => {
      release = done;
    });
    const original = reader.customer;
    reader.customer = async () => {
      await pending;
      return original();
    };
    const outcome = probe();
    device.close();
    release();
    await expect(outcome).rejects.toThrow('desktop_disconnected');
    await new Promise<void>((done) => setImmediate(done));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('空闲设备暂停时保留心跳且停止派发，执行期间暂停使在途核验失效', async () => {
    const { device, register, probe, disconnect, dispatched, result } = setup();
    register();
    device.receive({ ...beat, paused: true });
    await expect(probe()).rejects.toThrow('desktop_not_ready');
    expect(disconnect).not.toHaveBeenCalled();
    device.receive(beat);
    const sent = dispatched();
    const outcome = probe();
    await sent;
    device.receive({ ...beat, paused: true });
    await expect(outcome).rejects.toThrow('desktop_disconnected');
    device.receive(result);
    expect(device.ready).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
  it('无注册、无心跳或重复注册都停止连接', () => {
    jest.useFakeTimers();
    for (const state of ['register', 'heartbeat', 'duplicate']) {
      const { device, register, disconnect } = setup();
      if (state !== 'register') register();
      if (state === 'duplicate') device.receive(reg);
      else jest.advanceTimersByTime(state === 'register' ? 8001 : 40001);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(device.ready).toBe(false);
    }
  });
  it('回执超时断开，迟到的 dry_run 不能恢复会话', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const { device, register, probe, dispatched, disconnect, result } = setup();
    register();
    const sent = dispatched();
    const outcome = probe();
    await sent;
    jest.advanceTimersByTime(20001);
    await expect(outcome).rejects.toThrow('desktop_disconnected');
    device.receive(result);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(device.ready).toBe(false);
  });
});
