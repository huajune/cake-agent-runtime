import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { grant } from './desktop.fixture';
import { MessageDeliveryService } from '@channels/gateway/delivery/delivery.service';

const { TEST_WECOM_TLS_PORT: port, TEST_WECOM_TLS_DIR: dir } = process.env;
const enabled = dir && process.env.TEST_WECOM_TWO_PROCESSES === '1';
type Event = {
  kind: string;
  value?: unknown;
  receipts?: string[];
  claims?: string[];
  permits?: string[];
  sessions?: string[];
  lastCommit?: object;
  results?: Record<string, number>;
  states?: string[];
};
async function stop(p: ChildProcess) {
  if (p && p.exitCode === null && !p.signalCode) {
    const exited = once(p, 'exit');
    p.kill('SIGKILL');
    await exited;
  }
}
(enabled ? describe : describe.skip)('隔离双进程，真实 WSS 与合成企业微信', () => {
  it.each(['rotate', 'incoming', 'unknown', 'single'])(
    '%s',
    async (mode) => {
      let cake: ChildProcess, pea: ChildProcess;
      const events: Event[] = [];
      const count = (kind: string) => events.filter((e) => e.kind === kind).length;
      const wait = async (kind: string, n = 1) => {
        for (let i = 0; i < 800; i++) {
          const event = events.filter((e) => e.kind === kind)[n - 1];
          if (event) return event;
          await sleep(25);
        }
        throw new Error('timeout ' + kind + ' ' + events.map((e) => e.kind).join(','));
      };
      const startCake = async () => {
        const target = count('listening') + 1;
        cake = fork(resolve(__dirname, 'desktop-turn-host.ts'), [], {
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'test',
            TEST_WECOM_TLS_PORT: port,
            TEST_WECOM_TLS_DIR: dir,
          },
          execArgv: ['-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register'],
        });
        cake.on('message', (m: Event) => {
          events.push(m);
          if (m.kind === 'ticket' || m.kind === 'desktop') pea.send(m);
        });
        await wait('listening', target);
      };
      try {
        await startCake();
        pea = fork('tests/managed-process.mjs', [], {
          cwd: resolve('../peashot-agent'),
          execArgv: [],
          env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: dir + '/test.crt' },
        });
        pea.on('message', (m: Event) => {
          events.push(m);
          if (m.kind === 'observed') cake.send(m);
          if (m.kind === 'ticket') {
            if (cake.connected && count('listening') > count('killed')) cake.send(m);
            else pea.send({ kind: 'ticket', value: null });
          }
        });
        pea.send({ kind: 'login', account: grant });
        pea.send({
          kind: 'start',
          version: 4,
          scope: grant,
          countConfirmations: true,
          url: 'wss://127.0.0.1:' + port + '/channels/wecom-peashot/desktop',
        });
        await wait('heartbeat');
        cake.send({ kind: 'start', mode });
        const result = await wait('complete');
        const expected =
          mode === 'rotate'
            ? ['A1', 'A2', 'A3', 'B1', 'B2', 'C1']
            : mode === 'incoming'
              ? ['A1', 'B1', 'B2', 'C1']
              : mode === 'unknown'
                ? []
                : ['D1'];
        if (result.receipts.length !== expected.length)
          throw new Error(
            JSON.stringify({
              claims: result.claims,
              states: result.states,
              events: events.map((e) => e.kind),
            }),
          );
        expect(result.receipts).toEqual(expected);
        expect(count('click')).toEqual(mode === 'unknown' ? 1 : expected.length);
        expect(new Set(result.permits).size).toBe(count('click'));
        if (mode === 'rotate') {
          expect(result.claims).toEqual(expected);
          expect(result.states).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
          expect(result.results).toEqual({ 'rotate-A': 3, 'rotate-B': 2, 'rotate-C': 1 });
          expect(new Set(result.sessions.slice(1)).size).toBe(1);
          expect(result.sessions[0]).not.toEqual(result.sessions[1]);
          expect(count('confirmed')).toBe(2);
        }
        if (mode === 'incoming') {
          expect(result.results).toEqual({ 'incoming-A': 1, 'incoming-B': 2, 'incoming-C': 1 });
          expect(result.claims).not.toContain('A3');
        }
        if (mode === 'unknown') {
          await wait('unknown');
          await wait('disconnected');
          await sleep(550);
          expect(count('click')).toBe(1);
          expect(count('ready')).toBe(1);
          expect(result.results['unknown-A']).toBeUndefined();
        }
        if (mode === 'single') {
          events.push({ kind: 'killed' });
          await stop(cake);
          await startCake();
          await wait('ready', 2);
          cake.send({ kind: 'old', commit: result.lastCommit });
          await wait('ready', 3);
          expect(count('confirmed')).toBeGreaterThanOrEqual(3);
          expect(count('click')).toBe(1);
        }
      } finally {
        await stop(pea);
        await stop(cake);
      }
    },
    50000,
  );
});

it('两台电脑的不同账号同时执行，同号重入不领取第二份动作', async () => {
  let release: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active: string[] = [];
  const durable = {
    resumeSegments: async (t: { accountId: string }) => {
      active.push(t.accountId);
      if (t.accountId === 'a') await blocked;
      return t;
    },
  };
  const service = new MessageDeliveryService(null, null, null, null, null, durable as never);
  const call = (accountId: string, logicalTurnId: string) =>
    service.resumeDelivery(
      { accountId, logicalTurnId } as never,
      { connectionId: 'archive' } as never,
    );
  const a = call('a', '1');
  const second = call('a', '2');
  await expect(call('a', '1')).rejects.toThrow('desktop_turn_pending');
  await call('b', '1');
  expect(active).toEqual(['a', 'b']);
  release();
  await Promise.all([a, second]);
  expect(active).toEqual(['a', 'b', 'a']);
});
