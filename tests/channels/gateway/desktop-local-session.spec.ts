import { randomUUID } from 'node:crypto';
import { binding, session, wait } from './desktop-session.fixture';

describe('本机 WSS v4 会话的提交许可', () => {
  it('未经许可的界面回执不能确认派发，关闭连接且不发许可', async () => {
    const { peer, receipt, result, frames, ledger } = await session();
    peer.receive({ ...receipt, outcome: 'ui_observed' });
    expect(await result).toMatchObject({ unknownResult: false, retryable: false });
    expect(ledger.permit).not.toHaveBeenCalled();
    expect(frames).toHaveLength(2);
  });

  it('端侧不能在准备帧更改联系人', async () => {
    const { peer, prepared, result, ledger } = await session();
    peer.receive({ ...prepared, recipient: '另一个联系人' });
    expect(await result).toMatchObject({ unknownResult: false, retryable: false });
    expect(ledger.permit).not.toHaveBeenCalled();
  });

  it.each(['重复准备', '许可错配'])('提交后%s只记录结果未知，禁止重发', async (fault) => {
    const { peer, prepared, receipt, frames, ledger, result } = await session();
    peer.receive(prepared);
    await wait();
    expect(frames[2]?.type).toBe('task.commit');
    peer.receive(
      fault === '重复准备'
        ? prepared
        : { ...receipt, permitId: randomUUID(), outcome: 'ui_observed' },
    );
    expect(await result).toMatchObject({ unknownResult: true, retryable: false });
    expect(ledger.permit).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(3);
    expect(ledger.note).toHaveBeenCalledWith(
      binding,
      expect.anything(),
      prepared.sessionId,
      'disconnected',
      null,
    );
  });
});
