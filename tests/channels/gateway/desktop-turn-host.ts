// 仅供本机隔离测试。使用生产调度、路由和 WSS，内存替身只提供外部存档和账本。
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as assert from 'node:assert/strict';
import { DesktopHost } from '@channels/adapters/wecom-peashot/desktop-host.service';
import { PeashotAdapter } from '@channels/adapters/wecom-peashot/peashot.adapter';
import { MessageDeliveryService } from '@channels/gateway/delivery/delivery.service';
import { DurableReplyDeliveryService } from '@channels/gateway/delivery/durable-reply-delivery.service';
import { ChannelRouter } from '@channels/gateway/routing/channel-router';
import { runForTenant } from '@infra/supabase/business-tenant';
import type { TextCommand } from '@channels/gateway/contracts/channel-adapter';
import type { ActionCallbacks } from '@biz/action-execution/action-execution.types';
import type { ReplyTurn } from '@biz/reply-execution/reply-execution.types';
import { Logger } from '@nestjs/common';
import { grant, sample, scope, turn } from './desktop.fixture';
import { binding, directory } from './desktop-session.fixture';

Logger.overrideLogger(false);
const report = (kind: string, fields: object = {}) => process.send({ kind, ...fields });
const { TEST_WECOM_TLS_PORT: port, TEST_WECOM_TLS_DIR: dir } = process.env;
const env = {
  WECOM_DESKTOP_PORT: port,
  WECOM_DESKTOP_ENABLED: 'true',
  WECOM_DESKTOP_EXECUTE: 'true',
  WECOM_DESKTOP_CERT: dir + '/test.crt',
  WECOM_DESKTOP_KEY: dir + '/test.key',
};
const config = { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] };
const actor = {
  memberId: directory.accounts[0].memberId,
  userId: binding.userId,
  organization: scope.tenantId,
};
const { imBotId, deviceId } = scope;
const { msg, archive, reader } = sample();
const receipts: string[] = [],
  permits: string[] = [],
  claims: string[] = [],
  sessions: string[] = [];
const results: Record<string, number> = {};
let scenario = '',
  chat = '',
  lastCommit: object,
  observed: () => void;
const online = () => Reflect.get(host, 'online').get(imBotId);
const ledger = {
  heartbeat: async (_b: unknown, enabled: boolean) => {
    if (enabled) report('heartbeat');
  },
  current: async () => {},
  preflight: async () => {},
  reader: () => reader,
  input: async (_b: unknown, id: string) => {
    if (chat !== id) {
      chat = id;
      archive.splice(3);
      const ready = new Promise<void>((resolve) => {
        observed = resolve;
      });
      report('desktop', {
        messages: archive.map((m) => ({
          isSelf: m.from === grant.employeeUserId,
          text: m.text.content,
        })),
        unknown: scenario === 'unknown',
      });
      await ready;
    }
    const newInput = scenario === 'incoming' && receipts.at(-1) === 'A1' && id.endsWith('A');
    return { ...msg, chatId: id, messageId: newInput ? 'new-id' : msg.messageId };
  },
  permit: async (
    _b: unknown,
    cmd: TextCommand,
    sessionId: string,
    permitId: string,
    dispatchUntil: string,
  ) => {
    assert.equal(permits.includes(permitId), false);
    permits.push(permitId);
    sessions.push(sessionId);
    lastCommit = {
      ...grant,
      version: 4,
      type: 'task.commit',
      sessionId,
      permitId,
      dispatchUntil,
      externalRequestId: cmd.externalRequestId,
      dispatchAttemptId: cmd.attempt.dispatchAttemptId,
    };
    if (scenario === 'rotate' && cmd.text === 'A1') {
      // 仅改变测试宿主的下一段准入时间，在途许可仍然有效。
      const item = online();
      item.expires = Date.now() + 62000;
      await Reflect.get(host, 'prune').call(host);
      assert.equal(online(), item);
    }
    return 'issued';
  },
  note: async (
    _b: unknown,
    cmd: TextCommand,
    session: string,
    outcome: string,
    _draft: boolean,
    permit: string,
  ) => {
    if (outcome === 'unknown') {
      report('unknown');
      return;
    }
    assert.equal(outcome, 'ui_observed');
    assert.equal(permit, permits.at(-1));
    assert.equal(session, sessions.at(-1));
    await sleep(15);
    assert.equal(online()?.sessionId, session);
    receipts.push(cmd.text);
    // A2 前存档仍未回流，A3 前存档只追到 A1。
    if (cmd.text === 'A2')
      archive.push({
        ...archive[2],
        from: grant.employeeUserId,
        tolist: [msg.externalUserId],
        msgid: 'out1',
        text: { content: 'A1' },
      });
  },
};
const host = new DesktopHost(
  config as never,
  { read: async () => directory, expireConnections: async () => {} } as never,
  ledger as never,
);
const adapter = new PeashotAdapter(host);
const router = new ChannelRouter(
  [{ connectionId: 'stride-primary', sendText: () => assert.fail('禁止切渠道') } as never],
  'stride-primary',
  { choose: async () => binding.route } as never,
  (id, route) => adapter.forConnection(id, route),
);
const permit = { evaluate: async () => ({ allowed: true }) };
const executor = {
  execute: async (
    intent: { parameters: { text: string } },
    callbacks: ActionCallbacks<unknown>,
    options: { replySegment: { beforeClaim: () => Promise<void> } },
  ) => {
    await options.replySegment.beforeClaim();
    claims.push(intent.parameters.text);
    return callbacks.dispatch(randomUUID(), 'execute', {
      dispatchAttemptId: randomUUID(),
      actionId: randomUUID(),
      dispatchUntil: new Date(Date.now() + 60000).toISOString(),
    });
  },
};
const turns = {
  settle: async (t: ReplyTurn, r: { accepted: number }) => {
    results[t.logicalTurnId] = r.accepted;
    return t;
  },
};
const durable = new DurableReplyDeliveryService(
  turns as never,
  executor as never,
  null,
  permit as never,
  router,
);
const delivery = new MessageDeliveryService(
  router,
  null,
  { calculateDelay: () => assert.fail('PeaShot 不应读取 Stride 打字延迟') } as never,
  { markFirstSegmentSent: async () => {} } as never,
  permit as never,
  durable,
);
async function run(mode: string) {
  scenario = mode;
  const all = mode === 'single' ? [['D1']] : [['A1', 'A2', 'A3'], ['B1', 'B2'], ['C1']];
  const outcomes = await Promise.allSettled(
    all.map((replySegments) =>
      runForTenant(scope.tenantId, () => {
        const id = replySegments[0][0],
          chatId = turn.chatId.slice(0, -1) + id;
        const replyTurn = {
          ...turn,
          chatId,
          mode: 'execute',
          status: 'planned',
          fence: 1,
          logicalTurnId: mode + '-' + id,
          recovery: { tenantId: scope.tenantId, replySegments },
        };
        return delivery.deliverReply(
          { content: '合成测试' } as never,
          {
            replyTurn,
            imBotId,
            chatId,
            messageId: 'in3',
            imContactId: msg.imContactId,
            connectionId: scope.connectionId,
          } as never,
          false,
        );
      }),
    ),
  );
  report('complete', {
    claims,
    receipts,
    results,
    permits,
    sessions,
    lastCommit,
    states: outcomes.map((r) => r.status),
  });
}
async function main() {
  await host.onApplicationBootstrap();
  process.on('disconnect', () => process.exit(0));
  process.on('message', async ({ kind, mode, commit }) => {
    if (kind === 'ticket')
      report('ticket', {
        value: await host.issue(actor as never, { version: 4, deviceId, imBotId }),
      });
    if (kind === 'observed') observed();
    if (kind === 'start') await run(mode);
    if (kind === 'old') online().wire.send(commit);
  });
  report('listening');
}
void main();
