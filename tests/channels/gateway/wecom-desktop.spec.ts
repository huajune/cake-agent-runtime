import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { DesktopHost } from '@channels/adapters/wecom-peashot/desktop-host.service';
import { runForTenant } from '@infra/supabase/business-tenant';
import { grant, scope } from './desktop.fixture';
import { binding, directory, setup, session, wait } from './desktop-session.fixture';

describe('正式发送协议', () => {
  it('首段派发没有许可，收到准备帧后才签发', async () => {
    const { peer, prepared, frames, result, ledger } = await session();
    expect(frames[1]).not.toHaveProperty('permitId');
    expect(ledger.permit).not.toHaveBeenCalled();
    peer.receive(prepared);
    await wait();
    expect(frames[2]).toMatchObject({ type: 'task.commit', permitId: expect.any(String) });
    peer.close();
    await result;
  });
  it.each(['direct', 'legacy', 'draft', 'legacy_not_sent', 'wrong_permit', 'unknown', 'repeated'])(
    '续发随帧签发一次许可 %s',
    async (mode) => {
      const { peer, prepared, frames, receipt, result, ledger } = await session(1);
      const permitId = frames[1].permitId;
      expect(permitId).toEqual(expect.any(String));
      if (mode === 'legacy' || mode === 'repeated') {
        peer.receive(prepared);
        await wait();
        expect(frames[2]).toMatchObject({
          externalRequestId: prepared.externalRequestId,
          dispatchAttemptId: prepared.dispatchAttemptId,
          type: 'task.commit',
          permitId,
          dispatchUntil: frames[1].dispatchUntil,
        });
      }
      if (mode === 'repeated') peer.receive(prepared);
      else if (mode === 'legacy_not_sent')
        peer.receive({
          ...receipt,
          draftTouched: false,
          outcome: 'not_sent',
        });
      else if (mode === 'wrong_permit')
        peer.receive({
          ...receipt,
          permitId: randomUUID(),
          draftTouched: false,
          outcome: 'not_sent',
        });
      else
        peer.receive({
          ...receipt,
          permitId,
          draftTouched: mode !== 'draft',
          outcome: mode === 'draft' ? 'not_sent' : mode === 'unknown' ? 'unknown' : 'ui_observed',
        });
      if (mode === 'draft' || mode === 'legacy_not_sent') {
        expect(await result).toMatchObject({
          unknownResult: false,
          retryable: false,
          message: 'desktop_not_sent',
        });
        expect(ledger.note).toHaveBeenCalledWith(
          binding,
          expect.anything(),
          prepared.sessionId,
          'not_sent',
          false,
        );
        await wait();
        expect(peer.available).toBe(true);
      } else if (mode === 'unknown' || mode === 'repeated' || mode === 'wrong_permit') {
        expect(await result).toMatchObject({ unknownResult: true });
        expect(peer.available).toBe(false);
      } else expect(await result).toMatchObject({ outcome: 'ui_observed', permitId });
      expect(ledger.permit).toHaveBeenCalledTimes(1);
      expect(ledger.note).toHaveBeenCalledTimes(1);
      expect(frames.filter((f) => f.type === 'task.commit')).toHaveLength(
        ['legacy', 'repeated'].includes(mode) ? 1 : 0,
      );
      peer.close();
    },
  );
  it('许可落库途中暂停，晚到的成功响应不能发出 commit', async () => {
    const { peer, prepared, ledger, frames, result } = await session();
    let release: () => void;
    ledger.permit.mockImplementationOnce(
      () =>
        new Promise<'issued'>((resolve) => {
          release = () => resolve('issued');
        }),
    );
    peer.receive(prepared);
    await wait();
    expect(ledger.permit).toHaveBeenCalledTimes(1);
    peer.receive({ type: 'device.heartbeat', loggedIn: true, paused: true });
    release();
    await result;
    await wait();
    expect(frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
    expect(ledger.note).toHaveBeenCalledTimes(1);
  });
  it('回执绑定唯一许可，重复回执只结算一次', async () => {
    const { result, peer, ledger, frames, prepared, receipt } = await session();
    ledger.permit.mockImplementationOnce(async () => {
      expect(frames).toHaveLength(2);
      return 'issued' as const;
    });
    peer.receive(prepared);
    await wait();
    expect(frames[2]?.type).toBe('task.commit');
    peer.receive({ ...receipt, permitId: frames[2].permitId, outcome: 'ui_observed' });
    expect(await result).toMatchObject({ outcome: 'ui_observed', permitId: frames[2].permitId });
    peer.receive({ ...receipt, permitId: frames[2].permitId, outcome: 'ui_observed' });
    peer.receive({ ...receipt, outcome: 'duplicate' });
    await wait();
    expect(ledger.note).toHaveBeenCalledTimes(1);
    expect(ledger.note).toHaveBeenCalledWith(
      binding,
      expect.anything(),
      prepared.sessionId,
      'ui_observed',
      true,
      frames[2].permitId,
    );
    peer.receive(prepared);
    await wait();
    expect(ledger.permit).toHaveBeenCalledTimes(1);
    peer.close();
  });
  it.each([
    'sessionId',
    'imBotId',
    'corpId',
    'employeeUserId',
    'connectionId',
    'tenantId',
    'externalRequestId',
    'dispatchAttemptId',
    'version',
  ])('拒绝错误 %s', async (key) => {
    const { peer, prepared, ledger, result } = await session();
    peer.receive({ ...prepared, [key]: key === 'version' ? 3 : 'wrong' });
    expect(await result).toMatchObject({ unknownResult: false });
    expect(ledger.permit).not.toHaveBeenCalled();
  });
  it.each(['preparing', 'permitted', 'during', 'lost', 'denied', 'revoked'])(
    '故障边界 %s',
    async (fault) => {
      const { peer, ledger, prepared, frames, receipt, result } = await session();
      if (fault === 'denied') ledger.permit.mockRejectedValueOnce(new Error());
      if (fault === 'revoked') ledger.current.mockRejectedValueOnce(new Error());
      if (fault !== 'preparing') {
        peer.receive(prepared);
        await wait();
      }
      if (fault === 'permitted' || fault === 'during')
        peer.receive({
          ...receipt,
          outcome: fault === 'during' ? 'unknown' : 'not_sent',
          permitId: frames[2]?.permitId,
        });
      else peer.close();
      expect(await result).toMatchObject({
        unknownResult: ['during', 'lost'].includes(fault),
        retryable: false,
      });
      expect(frames.filter((f) => f.type === 'task.commit')).toHaveLength(
        ['lost', 'permitted', 'during'].includes(fault) ? 1 : 0,
      );
      peer.close();
    },
  );
});

const dir = process.env.TEST_WECOM_TLS_DIR;
(dir ? it : it.skip)(
  '本机 WSS 启停、成员票据、注册、派单、许可、回执与票据重放',
  async () => {
    const { command, ledger, part } = setup();
    const cert = dir + '/test.crt';
    const env = {
      WECOM_DESKTOP_HOST: '127.0.0.1',
      WECOM_DESKTOP_ENABLED: 'true',
      WECOM_DESKTOP_EXECUTE: 'true',
      WECOM_DESKTOP_CERT: cert,
      WECOM_DESKTOP_KEY: dir + '/test.key',
      WECOM_DESKTOP_PORT: process.env.TEST_WECOM_TLS_PORT,
    };
    const get = (k: keyof typeof env) => env[k];
    const host = new DesktopHost(
      { get, getOrThrow: get } as never,
      { read: async () => directory } as never,
      ledger as never,
    );
    await host.onApplicationBootstrap();
    const actor = {
      memberId: binding.route.memberId,
      userId: randomUUID(),
      organization: scope.tenantId,
    } as never;
    const req = { imBotId: grant.imBotId, deviceId: grant.deviceId, version: 4 };
    try {
      await expect(host.me(actor)).resolves.toMatchObject({
        account: {
          imBotId: grant.imBotId,
          employeeUserId: grant.employeeUserId,
          channel: 'wecom-peashot',
          hostingEnabled: true,
        },
      });
      directory.accounts[0].memberActive = false;
      await expect(host.me(actor)).resolves.toEqual({ account: null });
      await expect(host.issue(actor, req)).rejects.toThrow();
      directory.accounts[0].memberActive = true;
      for (const event of ['logout', 'account', 'corp'] as const) {
        let finish: () => void;
        ledger.current.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
        const issuing = host.issue(actor, req);
        await wait();
        if (event === 'logout') host.revoke(actor);
        else host.invalidate(event, event === 'account' ? grant.imBotId : grant.corpId);
        finish();
        await expect(issuing).rejects.toThrow();
      }
      await expect(
        host.issue(
          { memberId: randomUUID(), userId: randomUUID(), organization: scope.tenantId } as never,
          req,
        ),
      ).rejects.toThrow();
      directory.accounts[0].hostingEnabled = false;
      try {
        await expect(host.issue(actor, req)).resolves.toMatchObject({ version: 4 });
        expect(ledger.heartbeat).not.toHaveBeenCalled();
        const observation = await host.issue(actor, { ...req, version: 3 });
        const { token, expires: _, employeeUserId: _employee, ...v3 } = observation;
        const readOnly = new WebSocket(
          'wss://127.0.0.1:' + env.WECOM_DESKTOP_PORT + '/channels/wecom-peashot/desktop',
          {
            ca: readFileSync(cert),
            headers: { Authorization: 'Bearer ' + token },
          },
        );
        await once(readOnly, 'open');
        readOnly.send(JSON.stringify({ ...v3, type: 'device.register', mode: 'observe' }));
        expect(JSON.parse(String((await once(readOnly, 'message'))[0]))).toMatchObject({
          type: 'device.ready',
          version: 3,
        });
        // 服务端对越权帧强制断开，TLS 可直接返回 ECONNRESET。
        const closed = new Promise<void>((resolve, reject) => {
          readOnly.once('close', () => resolve());
          readOnly.once('error', (err: NodeJS.ErrnoException) => {
            if (err.code !== 'ECONNRESET') reject(err);
          });
        });
        readOnly.send(
          JSON.stringify({ ...v3, type: 'task.prepared', targetMatches: true, draftMatches: true }),
        );
        await closed;
        expect(ledger.heartbeat).not.toHaveBeenCalled();
        expect(ledger.permit).not.toHaveBeenCalled();
      } finally {
        directory.accounts[0].hostingEnabled = true;
      }
      const { token, expires: _, ...base } = await host.issue(actor, req);
      const connect = () =>
        new WebSocket(
          'wss://127.0.0.1:' + env.WECOM_DESKTOP_PORT + '/channels/wecom-peashot/desktop',
          { ca: readFileSync(cert), headers: { Authorization: 'Bearer ' + token } },
        );
      const socket = connect();
      await once(socket, 'open');
      const response = async () => JSON.parse(String((await once(socket, 'message'))[0]));
      const send = (msg: object) => socket.send(JSON.stringify({ ...base, ...msg }));
      send({ type: 'device.register', mode: 'execute' });
      expect((await response()).type).toBe('device.ready');
      send({ type: 'device.heartbeat', loggedIn: true, paused: false });
      await expect(once(connect(), 'open')).rejects.toThrow('401');
      const dispatch = response();
      const attempted = runForTenant(scope.tenantId, () => host.send(binding.route, command)).catch(
        (error) => error,
      );
      expect((await dispatch).task.text).toBe(part.text);
      const ids = {
        externalRequestId: part.externalRequestId,
        dispatchAttemptId: part.dispatchAttemptId,
      };
      send({ ...ids, type: 'task.prepared', draftMatches: true, targetMatches: true });
      const permit = await response();
      expect(permit.type).toBe('task.commit');
      send({
        ...ids,
        type: 'task.result',
        permitId: permit.permitId,
        outcome: 'ui_observed',
        draftTouched: true,
      });
      expect(await attempted).toMatchObject({ outcome: 'ui_observed', permitId: permit.permitId });
      expect(ledger.permit).toHaveBeenCalledTimes(1);
      host.revoke(actor);
    } finally {
      await host.onModuleDestroy();
    }
  },
  15000,
);
