import { randomUUID } from 'node:crypto';
import { DesktopConnection } from '@channels/adapters/wecom-peashot/desktop-connection';
import type { DesktopBinding } from '@channels/adapters/wecom-peashot/desktop-ledger';
import type { TextCommand } from '@channels/gateway/contracts/channel-adapter';
import { deliveryFor, type WecomDirectory } from '@/types/wecom-channel';
import { runForTenant } from '@infra/supabase/business-tenant';
import { grant, scope, sample, turn, segment } from './desktop.fixture';

export const directory: WecomDirectory = {
  corps: [
    {
      corpId: scope.corpId,
      name: 'test',
      archiveConnectionId: scope.connectionId,
      credentialRef: 'ref',
      revision: 1,
    },
  ],
  accounts: [
    {
      imBotId: grant.imBotId,
      employeeUserId: grant.employeeUserId,
      tenantId: grant.tenantId,
      corpId: grant.corpId,
      revision: 1,
      channel: 'wecom-peashot',
      hostingEnabled: true,
      memberId: randomUUID(),
      memberActive: true,
      strideVerified: false,
      archiveVerified: true,
      effectiveAt: new Date(0).toISOString(),
    },
  ],
};
export const binding: DesktopBinding = {
  userId: randomUUID(),
  grant,
  route: deliveryFor(directory, scope.imBotId, scope.tenantId),
  corp: directory.corps[0],
};
export const wait = () => new Promise<void>((resolve) => setImmediate(resolve));
export function setup() {
  const { msg, reader } = sample();
  const part = segment();
  const ledger = {
    heartbeat: jest.fn(async () => {}),
    current: jest.fn(async () => {}),
    input: async () => msg,
    reader: () => reader,
    preflight: async () => {},
    permit: jest.fn(async () => 'issued' as const),
    note: jest.fn(async () => {}),
  };
  const command = {
    ...part,
    imBotId: msg.imBotId,
    imContactId: msg.imContactId,
    chatId: msg.chatId,
    token: '',
    attempt: {
      ...part,
      turn: { ...turn, logicalTurnId: 'turn', recovery: { replySegments: [part.text] } },
      actionId: 'action',
      recheck: async () => true,
    },
  } as unknown as TextCommand;
  return { command, ledger, part };
}
export async function session(index = 0) {
  const { command, ledger, part } = setup();
  if (index) {
    command.attempt.index = index;
    command.attempt.turn.recovery.replySegments = Array(index + 1).fill(command.text);
  }
  const frames: Record<string, unknown>[] = [];
  const base = { ...grant, version: 4, sessionId: randomUUID() };
  let dispatched: () => void;
  const dispatch = new Promise<void>((resolve) => {
    dispatched = resolve;
  });
  const wire = {
    send: (f: Record<string, unknown>) => {
      frames.push(f);
      if (f.type === 'task.dispatch') dispatched();
    },
    disconnect: () => peer.close(),
  };
  const peer = new DesktopConnection(wire, binding, base.sessionId, ledger as never);
  const correlation = {
    ...base,
    externalRequestId: part.externalRequestId,
    dispatchAttemptId: part.dispatchAttemptId,
  };
  const prepared = {
    ...correlation,
    type: 'task.prepared',
    draftMatches: true,
    targetMatches: true,
  };
  peer.receive({ ...base, type: 'device.register', mode: 'execute' });
  peer.receive({ ...base, type: 'device.heartbeat', loggedIn: true, paused: false });
  await wait();
  const result = runForTenant(scope.tenantId, () => peer.send(command)).catch((error) => error);
  // 等待异步头像核验实际产出帧，或提前返回失败。调度轮数无法证明任务已就绪。
  await Promise.race([dispatch, result]);
  expect(frames.map((f) => f.type)).toEqual(['device.ready', 'task.dispatch']);
  return {
    result,
    frames,
    peer,
    ledger,
    prepared,
    receipt: { ...correlation, type: 'task.result', draftTouched: true },
  };
}
