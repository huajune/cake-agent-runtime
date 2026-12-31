import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { randomUUID } from 'node:crypto';
import { BusinessTenantResolver, runForTenant } from '@infra/supabase/business-tenant';
import { ChannelIntakeService, canReply } from '@channels/gateway/ingress/channel-intake.service';
import { ChannelGatewayService } from '@channels/gateway/ingress/channel-gateway.service';
import { ChatMessageRepository } from '@biz/message/repositories/chat-message.repository';
import { ChatSessionService } from '@biz/message/services/chat-session.service';
import { identify, officialMessage } from '@channels/adapters/wecom-peashot/archive-message';
import { ArchiveSync } from '@channels/adapters/wecom-peashot/archive-sync.service';
import { NOT_EXTERNAL_CONTACT, OfficialApi } from '@channels/adapters/wecom-peashot/official-api';
import type { ContactQuery } from '@channels/adapters/wecom-peashot/desktop-contact';
import {
  directorySchema,
  observationFor,
  deliveryFor,
  type WecomDirectory,
} from '@/types/wecom-channel';
import { STRIDE_PRIMARY_CONNECTION, VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';
import { WecomDelivery } from '@channels/gateway/routing/wecom-delivery.service';
import { ChannelRouter } from '@channels/gateway/routing/channel-router';
import { archivePage } from '@channels/adapters/wecom-peashot/finance-sdk.types';
import { MessageCallbackAdapterService } from '@channels/adapters/wecom-stride/ingress/callback-adapter.service';
import { MessageParser } from '@channels/gateway/utils/message-parser.util';
import {
  ContactType,
  MessageType,
  MessageSource,
  type InboundMessage,
} from '@channels/gateway/contracts/inbound-message';
import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';
import { PERMITTED_ACTION } from '@/types/action-permit.types';
import type { TextCommand } from '@channels/gateway/contracts/channel-adapter';
import { StrideWebhookService } from '@channels/adapters/wecom-stride/ingress/stride-webhook.service';
import {
  ContactTypeFilterRule,
  SupportedMessageTypeFilterRule,
  EmptyContentFilterRule,
  SourceMessageFilterRule,
} from '@channels/gateway/session/filter-rules/message-filter.rules';

function directory() {
  const corps = [1, 2, 3].map((i) => ({
    corpId: 'org' + i,
    name: 'test',
    archiveConnectionId: 'archive' + i,
    revision: 1,
    credentialRef: 'key' + i,
  }));
  return directorySchema.parse({
    corps,
    accounts: corps.map((c, i) => ({
      corpId: c.corpId,
      imBotId: 'bot' + i,
      employeeUserId: 'hr01',
      memberId: randomUUID(),
      channel: i === 2 ? 'wecom-stride' : 'wecom-peashot',
      hostingEnabled: i !== 1,
      memberActive: true,
      archiveVerified: true,
      strideVerified: true,
      tenantId: 'shared',
      ...(i === 2 && { groupId: 'group' }),
      revision: 1,
      effectiveAt: new Date(Date.now() - 3600000).toISOString(),
    })),
  });
}
function official(d: WecomDirectory, i = 0, msgid = 'same', action = 'send', self = false) {
  const [from, to] = self ? ['hr01', 'ext'] : ['ext', 'hr01'];
  const row = {
    seq: '9007199254740995',
    msgid,
    msgtype: action === 'recall' ? 'revoke' : 'text',
    action,
    msgtime: Date.now(),
    roomid: '',
    from,
    tolist: [to],
    text: action === 'recall' ? undefined : { content: 'demo' },
  };
  return officialMessage(
    row,
    identify(
      d.corps[i],
      d.accounts.map((a) => ({ ...a, channel: 'wecom-peashot' as const })),
      row,
    ),
    {
      external_contact: {
        name: 'Same',
        type: 1,
        external_userid: 'ext',
        avatar: 'https://example.invalid/a',
      },
      follow_user: [{ userid: 'hr01' }],
    },
    false,
  );
}
function services() {
  const d = directory();
  const db = new Map<string, Record<string, unknown>>();
  let fail = false;
  const rpc = jest.fn((_name: string, p: { p_chat: string; p_contact: string | null }) => ({
    abortSignal: async () => ({
      data: { chatId: p.p_chat, imContactId: p.p_contact ?? db.get('original')?.im_contact_id },
    }),
  }));
  const client = {
    rpc,
    from: () => {
      let id: string, values: Record<string, unknown>, operation: string;
      let nullColumn: string;
      const matches: Record<string, unknown> = {};
      const q = {
        upsert: (v: Record<string, unknown>) => {
          operation = 'insert';
          values = v;
          id = String(v.message_id);
          return q;
        },
        select: () => q,
        abortSignal: () => q,
        update: (v: Record<string, unknown>) => {
          operation = 'update';
          values = v;
          return q;
        },
        eq: (key: string, value: unknown) => {
          matches[key] = value;
          if (key === 'message_id') id = String(value);
          return q;
        },
        limit: () => q,
        is: (key: string, value: null) => {
          if (value === null) nullColumn = key;
          return q;
        },
        lt: () => q,
        then: (done: (v: unknown) => void) => void q.maybeSingle().then(done),
        maybeSingle: async () => {
          if (fail) return { error: { message: 'offline' } };
          if (!id) {
            const data = [...db.values()].find((row) =>
              Object.entries(matches).every(([key, value]) => row[key] === value),
            );
            return { data: data ?? null };
          }
          if (operation === 'insert') {
            if (db.has(id)) return { data: null };
            db.set(id, values);
          }
          if (operation === 'update') {
            if (nullColumn && db.get(id)[nullColumn] != null) return { count: 0, data: null };
            Object.assign(db.get(id), values);
          }
          return { data: db.get(id) };
        },
      };
      return q;
    },
  };
  const repo = new ChatMessageRepository({ getSupabaseClient: () => client } as never);
  const history = new ChatSessionService(repo);
  const append = jest.spyOn(
    history as unknown as { appendToShortTermCache: () => Promise<void> },
    'appendToShortTermCache',
  );
  const runtime = {
    isAiReplyEnabled: jest.fn(() => true),
    syncSnapshot: async () => {},
    isMessageMergeEnabled: () => true,
  };
  const intake = new ChannelIntakeService(
    { read: async () => d } as never,
    { resolve: async () => ['shared'] } as never,
    history,
    runtime as never,
    {
      validate: async (m: InboundMessage) =>
        new SourceMessageFilterRule().evaluate(m) ??
        new ContactTypeFilterRule().evaluate(m) ??
        new SupportedMessageTypeFilterRule().evaluate(m) ??
        new EmptyContentFilterRule().evaluate(m) ?? { pass: true },
    } as never,
  );
  const enqueue = jest.fn(async (_m: InboundMessage) => {});
  const filter = new SourceMessageFilterRule();
  const pipeline = {
    execute: async (m: InboundMessage, checked?: { historyOnly?: boolean }) => {
      return { shouldDispatch: !checked?.historyOnly && !m.isSelf && !filter.evaluate(m) };
    },
  };
  const markHistoryStored = jest.fn(async () => {});
  const gateway = new ChannelGatewayService(
    { addMessage: enqueue } as never,
    {} as never,
    pipeline as never,
    {
      markHistoryStored,
      hasTrace: async () => true,
      updateDispatch: jest.fn(),
      buildFailureMetadata: jest.fn(),
    } as never,
    { recordFailure: jest.fn() } as never,
    runtime as never,
    intake,
  );
  return {
    d,
    history,
    db,
    rpc,
    append,
    markHistoryStored,
    enqueue,
    runtime,
    gateway,
    intake,
    fail: (v: boolean) => {
      fail = v;
    },
  };
}

const token = { errcode: 0, access_token: 'fixture', expires_in: 7200 };
const missing = { errcode: 84061, errmsg: 'not external contact' };
const emptyFollowers = { ...missing, follow_user: [] };
const visible = {
  errcode: 0,
  external_contact: {
    name: 'fixture',
    type: 1,
    external_userid: 'visible',
    avatar: 'https://wx.qlogo.cn/fixture',
  },
  follow_user: [{ userid: 'hr01' }],
};
const secrets = { customerSecret: 'fixture', archiveSecret: 'archive' };
it('客户详情仅首页明确的数字 84061 可供存档使用，桌面核验、令牌、续页和其他错误仍拒绝', async () => {
  const target = {
    corpId: 'org1',
    connectionId: 'archive1',
    externalUserId: 'visible',
    employeeUserId: 'hr01',
  };
  const api = (...responses: unknown[]) =>
    new OfficialApi(target, secrets, async () => Response.json(responses.shift()));
  for (const response of [missing, emptyFollowers]) {
    await expect(api(token, response).profile()).resolves.toEqual({ detail: NOT_EXTERNAL_CONTACT });
    await expect(api(token, response).customer()).rejects.toThrow('wecom_customer_unverified');
  }
  for (const pages of [
    [missing],
    [token, { ...visible, next_cursor: 'more' }, missing],
    [token, { ...visible, next_cursor: 'more' }, emptyFollowers],
    [token, { ...missing, follow_user: visible.follow_user }],
    [token, { ...missing, follow_user: null }],
    [token, { ...emptyFollowers, external_contact: visible.external_contact }],
    [token, { ...visible, errcode: 84061 }],
    [token, { errcode: '84061' }],
    [token, { errcode: 48002 }],
    [token, { errcode: 0 }],
    [token, { ...visible, follow_user: [{ userid: 'someone' }] }],
  ])
    await expect(api(...pages).profile()).rejects.toThrow('wecom_customer_unverified');
});

function archiveFixture(beforeGrants?: () => Promise<void>) {
  const s = services();
  const corp = s.d.corps[0];
  const rows = Array.from({ length: 17 }, (_, i) => ({
    seq: String(i + 1),
    msgid: 'fixture' + i,
    msgtype: 'text',
    action: 'send',
    msgtime: Date.now(),
    roomid: '',
    from: i === 16 ? 'visible' : 'gone',
    tolist: ['hr01'],
    text: { content: 'demo' },
  }));
  const agree = ['gone', 'visible'].map((exteranalopenid) => ({
    userid: 'hr01',
    exteranalopenid,
    agree_status: 'Agree',
    status_change_time: 1,
  }));
  const employees = new Set(['hr01']);
  const profile = jest.fn((id: string): unknown => (id === 'gone' ? emptyFollowers : visible));
  const request: typeof fetch = async (url) => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname.endsWith('/gettoken')) return Response.json(token);
    if (pathname.endsWith('/check_single_agree')) {
      await beforeGrants?.();
      return Response.json({ errcode: 0, agreeinfo: agree });
    }
    if (pathname.endsWith('/externalcontact/get'))
      return Response.json(profile(searchParams.get('external_userid')));
    throw new Error('unexpected_request');
  };
  const lease = {
    seq: '0',
    history: false,
    pace: jest.fn(),
    renew: jest.fn(),
    behind: jest.fn(),
    failed: jest.fn(),
    release: jest.fn(),
    commit: jest.fn((seq: string) => {
      lease.seq = seq;
    }),
  };
  const read = jest.fn(async () => s.d);
  const sync = new ArchiveSync(
    { get: () => 'true' } as never,
    { read } as never,
    { acquire: async () => lease, fresh: async () => true } as never,
    {
      page: async () => ({
        rows: rows.slice(Number(lease.seq)),
        revision: 'r',
        excludedEmployees: [],
      }),
      employees: async () => employees,
      verifyRevision: async () => {},
      api: async (_c: unknown, q: ContactQuery) => new OfficialApi(q, secrets, request),
      archiveProfile: async (_c: unknown, q: ContactQuery) =>
        (await new OfficialApi(q, secrets, request).profile()).detail,
    } as never,
    s.gateway,
  );
  return { ...s, rows, agree, employees, profile, lease, read, run: () => sync.wake(corp) };
}

it('同意核验在途时并发获取各会话资料，授权未返回前不入库、不提交游标', async () => {
  let release: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = jest.fn(() => gate);
  const { run, profile, lease, db } = archiveFixture(started);
  const done = run();
  await new Promise((resolve) => setImmediate(resolve));
  expect(started).toHaveBeenCalledTimes(1);
  expect(profile).toHaveBeenCalledTimes(2);
  expect(db.size).toBe(0);
  expect(lease.commit).not.toHaveBeenCalled();
  release();
  await done;
  expect(lease.failed).not.toHaveBeenCalled();
  expect(lease.seq).toBe('17');
});

it('存档只有一条己方消息也要先置为落后，入库后继续拉到空页才允许签发', async () => {
  const { rows, agree, lease, profile, db, run, enqueue } = archiveFixture();
  rows.splice(1);
  Object.assign(rows[0], { from: 'hr01', tolist: ['visible'] });
  agree.shift();
  await run();
  expect(lease.failed).not.toHaveBeenCalled();
  expect(lease.behind).toHaveBeenCalledTimes(1);
  expect(lease.behind.mock.invocationCallOrder[0]).toBeLessThan(
    profile.mock.invocationCallOrder[0],
  );
  expect(lease.commit.mock.calls).toEqual([
    ['1', false, undefined],
    ['1', true, undefined],
  ]);
  expect(db.size).toBe(1);
  expect(enqueue).not.toHaveBeenCalled();
});

it('空页只在拉取前和提交前各查一次目录，提交前撤销凭据仍然阻止追平', async () => {
  const { rows, lease, read, d, run } = archiveFixture();
  rows.splice(0);
  read.mockResolvedValueOnce(d).mockResolvedValueOnce({ ...d, corps: [] });
  await run();
  expect(read).toHaveBeenCalledTimes(2);
  expect(lease.failed).toHaveBeenCalledTimes(1);
  expect(lease.commit).not.toHaveBeenCalled();
});

it('已许可单聊遇到 84061 只存历史，同页其余客户正常处理，资料恢复重放不追发', async () => {
  const { db, run, profile, lease, enqueue } = archiveFixture();
  await run();
  expect(lease.failed).not.toHaveBeenCalled();
  expect(lease.commit.mock.calls).toEqual([
    ['17', false, undefined],
    ['17', true, undefined],
  ]);
  expect(profile.mock.calls).toEqual([['gone'], ['visible']]);
  const history = [...db.values()].filter((r) => r.external_user_id === 'gone');
  expect(history).toHaveLength(16);
  expect(new Set(history.map((r) => r.chat_id)).size).toBe(1);
  for (const row of history) {
    expect(row).toMatchObject({
      contact_type: 'UNKNOWN',
      tenant_id: 'shared',
      ingress_pending: false,
      ingress_version: expect.stringMatching(/^history\//),
      payload: { archiveHistoryOnly: true },
    });
    expect(row.candidate_name).toBeUndefined();
    expect(row.avatar).toBeUndefined();
  }
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0][0].externalUserId).toBe('visible');
  Object.assign(history[0], { ingress_pending: true, ingress_claim: null });
  lease.seq = '0';
  profile.mockImplementation((external_userid) => ({
    ...visible,
    external_contact: { ...visible.external_contact, external_userid },
  }));
  await run();
  expect(lease.failed).not.toHaveBeenCalled();
  expect(db.size).toBe(17);
  expect(history[0]).toMatchObject({ ingress_pending: false, contact_type: 'UNKNOWN' });
  expect(enqueue).toHaveBeenCalledTimes(1);
});

it('员工、外部双方、同意时间或资料错误码不能核实时整页保留，同意检查返回拒绝时丢弃并行读取的资料且不存正文', async () => {
  for (const scenario of ['staff', 'pair', 'late', 'profile', 'denied']) {
    const { db, run, employees, agree, rows, lease, profile } = archiveFixture();
    if (scenario === 'staff') {
      employees.delete('hr01');
      employees.add('other');
    }
    if (scenario === 'pair') agree[0].exteranalopenid = 'other';
    if (scenario === 'late') agree[0].status_change_time = Math.ceil(rows[0].msgtime / 1000) + 1;
    if (scenario === 'profile')
      profile.mockReturnValue({ errcode: 48002, errmsg: 'not external contact' });
    if (scenario === 'denied') agree[0].agree_status = 'Disagree';
    await run();
    if (scenario === 'denied') {
      expect(profile).toHaveBeenCalledTimes(2);
      expect([...db.values()].map((m) => m.external_user_id)).toEqual(['visible']);
      expect(db.size).toBe(1);
      expect(lease.seq).toBe('17');
    } else {
      expect(lease.failed).toHaveBeenCalledTimes(1);
      expect(lease.commit).not.toHaveBeenCalled();
      expect(db.size).toBe(0);
    }
  }
});

it('存档许可独立于托管绑定，未分配组织的 84061 单聊沿用隔离历史，不触发派发', async () => {
  const { d, db, run, enqueue, lease } = archiveFixture();
  d.accounts.shift();
  await run();
  expect(lease.seq).toBe('17');
  expect(db.size).toBe(17);
  expect(
    [...db.values()].every((row) => row.history_only_reason === 'wecom_identity_pending'),
  ).toBe(true);
  expect(enqueue).not.toHaveBeenCalled();
});

it('同租户、同员工、同外部 ID、同 msgid 各自入库一次。关闭托管、己方、补历史和媒体只写历史', async () => {
  const { d, db, gateway, append, enqueue, runtime } = services();
  const a = official(d),
    b = official(d, 1);
  expect(a.chatId).not.toBe(b.chatId);
  for (const m of [
    a,
    b,
    a,
    b,
    official(d, 0, 'self', 'send', true),
    official(d, 0, 'revoked', 'recall'),
  ])
    await gateway.accept(m);
  const old = official(d, 0, 'backfill');
  old.archive.historyOnly = true;
  await gateway.accept(old);
  const expired = official(d, 0, 'expired');
  expired.timestamp = String(Date.now() - 600000);
  await gateway.accept(expired);
  runtime.isAiReplyEnabled.mockReturnValue(false);
  const muted = official(d, 0, 'off');
  await gateway.accept(muted);
  runtime.isAiReplyEnabled.mockReturnValue(true);
  d.accounts[1].hostingEnabled = true;
  await gateway.accept(b);
  await gateway.accept(muted);
  expect(db.size).toBe(7);
  expect(append).toHaveBeenCalledTimes(7);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(db.get(a.messageId)).toMatchObject({
    upstream_msgid: 'same',
    archive_seq: '9007199254740995',
    source: 'UNKNOWN',
    tenant_id: 'shared',
  });
  d.accounts[0].revision++;
  expect(canReply(d, a, 'shared')).toBe(false);
});
it('己方存档保留发送时的渠道，切换后重放和迟到的消息不能改归新渠道', async () => {
  const { d, db, gateway, enqueue } = services();
  const account = d.accounts[2];
  const sent = official(d, 2, 'stride-before-switch', 'send', true);
  const late = official(d, 2, 'late', 'send', true);
  const switchedAt = Date.now() - 5000;
  sent.timestamp = String(switchedAt - 1000);
  late.timestamp = sent.timestamp;
  Object.assign(late.payload, { archiveHostingChannel: 'wecom-peashot' });
  await gateway.accept(sent);
  expect(db.get(sent.messageId)?.payload).toMatchObject({ archiveHostingChannel: 'wecom-stride' });

  account.channel = 'wecom-peashot';
  account.effectiveAt = new Date(switchedAt).toISOString();
  account.revision++;
  account.strideVerified = false;
  delete account.groupId;
  const current = official(d, 2, 'after-switch', 'send', true);
  const history = official(d, 2, 'history', 'send', true);
  history.archive.historyOnly = true;
  await gateway.accept(sent);
  await gateway.accept(late);
  await gateway.accept(history);
  await gateway.accept(current);
  expect(db.get(sent.messageId)?.payload).toMatchObject({ archiveHostingChannel: 'wecom-stride' });
  expect(db.get(late.messageId)?.payload).not.toHaveProperty('archiveHostingChannel');
  expect(db.get(history.messageId)?.payload).not.toHaveProperty('archiveHostingChannel');
  expect(db.get(current.messageId)?.payload).toMatchObject({
    archiveHostingChannel: 'wecom-peashot',
  });
  expect(enqueue).not.toHaveBeenCalled();
});

it('写库失败、入队前中断可重放。身份冲突、正文冲突或跨连接时阻断', async () => {
  const { d, fail, db, append, enqueue, gateway, intake } = services();
  const m = official(d);
  fail(true);
  await expect(gateway.accept(m)).rejects.toThrow('lookup_failed');
  expect(enqueue).not.toHaveBeenCalled();
  fail(false);
  await expect(
    intake.receive(m, async () => {
      throw new Error('crash');
    }),
  ).rejects.toThrow('crash');
  await gateway.accept(m);
  await gateway.accept(m);
  // 重领时重试热缓存镜像，实际 Redis 列表中的唯一性由 local-stack 验证。
  expect(append).toHaveBeenCalledTimes(2);
  expect(enqueue).toHaveBeenCalledTimes(1);
  await expect(gateway.accept({ ...m, payload: { text: 'changed' } })).rejects.toThrow('conflict');
  await expect(gateway.accept({ ...m, imContactId: 'wrong' })).rejects.toThrow('conflict');
  await expect(gateway.accept({ ...m, connectionId: 'archive2' })).rejects.toThrow('untrusted');
  expect(db.size).toBe(1);
  expect(db.get(m.messageId).ingress_pending).toBe(false);
});
it('客户类型变化不能掩盖正文、序号或外部身份冲突，两种已知类型仍不能混用', async () => {
  const { d, gateway, db, enqueue } = services();
  const original = official(d);
  const absent = {
    ...original,
    contactType: ContactType.UNKNOWN,
    archive: { ...original.archive, historyOnly: true },
  };
  await gateway.accept(original);
  await gateway.accept(absent);
  for (const replay of [
    { ...absent, payload: { text: 'changed' } },
    { ...absent, archive: { ...absent.archive, seq: '1' } },
    { ...absent, externalUserId: 'other' },
    { ...original, contactType: ContactType.ENTERPRISE_WECHAT },
  ])
    await expect(gateway.accept(replay)).rejects.toThrow('inbound_identity_conflict');
  expect(db.size).toBe(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
});
it('Stride 回调保持原 ID，清理伪造属性，关闭托管和己方不派发', async () => {
  const { d, db, append, enqueue, gateway } = services();
  const hook = new StrideWebhookService(gateway, undefined, {
    get: () => 'fixture-token',
  } as never);
  const event = {
    ...official(d, 2),
    messageId: 'original',
    botUserId: 'untrusted',
    token: 'fixture-token',
    source: MessageSource.MOBILE_PUSH,
  };
  await hook.handleMessage({ ...event });
  await hook.handleMessage({ ...event });
  await hook.handleMessage({ ...event, messageId: 'manual', isSelf: true });
  d.accounts[2].hostingEnabled = false;
  await hook.handleMessage({ ...event, messageId: 'disabled' });
  expect(db.get('original').hosting_connection_id).toBe('stride-primary');
  expect(append).toHaveBeenCalledTimes(3);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0][0].archive).toBeUndefined();
  expect(enqueue.mock.calls[0][0].botUserId).toBe(d.accounts[2].employeeUserId);
  expect(enqueue.mock.calls[0][0][VERIFIED_HOSTING_ROUTE].connectionId).toBe('stride-primary');
});
it('己方入站中断后重领，成功后不再重复触发人工接管', async () => {
  const { d, db, intake, append } = services();
  const m = official(d, 0, 'paused', 'send', true);
  const pause = jest
    .fn()
    .mockRejectedValueOnce(new Error('pause_unavailable'))
    .mockResolvedValue(undefined);
  await expect(intake.receive(m, pause)).rejects.toThrow('pause_unavailable');
  expect(db.get(m.messageId).ingress_pending).toBe(true);
  await intake.receive(m, pause);
  await intake.receive(m, pause);
  expect(pause).toHaveBeenCalledTimes(2);
  expect(append).toHaveBeenCalledTimes(2);
  expect(db.get(m.messageId).ingress_pending).toBe(false);
});
it('首次为存档补录，即使换实时入口重领也不能追发', async () => {
  const { d, db, gateway, enqueue } = services();
  const m = official(d);
  m.archive.historyOnly = true;
  await gateway.accept(m);
  const record = db.get(m.messageId);
  expect(record.ingress_version).toMatch(/^history\//);
  Object.assign(record, { ingress_pending: true, ingress_claim: null });
  m.archive.historyOnly = false;
  await gateway.accept(m);
  expect(record.ingress_pending).toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
});
it('按连接分组查询租户后恢复输入顺序', async () => {
  const rpc = jest.fn((_fn: string, p: { p_connection_id: string; p_events: unknown[] }) => ({
    abortSignal: async () => ({
      data: p.p_events.map(() => (p.p_connection_id === 'archive1' ? 'a' : 'b')),
    }),
  }));
  const tenants = new BusinessTenantResolver({ getSupabaseClient: () => ({ rpc }) } as never);
  expect(
    await tenants.resolve([
      { connectionId: 'archive1', at: 1 },
      { at: 1 },
      { connectionId: 'archive1', at: 2 },
    ]),
  ).toEqual(['a', 'b', 'a']);
  expect(rpc).toHaveBeenCalledTimes(2);
});
it('已登记账号拒绝方向不明的消息，不能用嵌套字段冒充原回执号', async () => {
  const { d, db, gateway, enqueue } = services();
  const hook = new StrideWebhookService(gateway, undefined, { get: () => 'test' } as never);
  const callback = {
    ...official(d, 2),
    token: 'test',
    source: MessageSource.MOBILE_PUSH,
    payload: { text: 'sample', externalRequestId: 'cake_fake', channelMessageId: 'fake' },
  };
  await expect(hook.handleMessage({ ...callback, isSelf: undefined })).rejects.toThrow(
    'unverified_sender_direction',
  );
  expect(db.size).toBe(0);
  await hook.handleMessage({ ...callback, isSelf: true });
  expect(db.get(callback.messageId).payload).toEqual({ text: 'sample' });
  expect(enqueue).not.toHaveBeenCalled();
  expect(canReply(d, { ...callback, isSelf: true }, 'shared')).toBe(false);
});
it('Stride 回调省略 isSelf 的候选人来信与 coworker=true 的己方回推均可正常入库与派发', async () => {
  const { d, db, gateway, enqueue } = services();
  const normalize = new MessageCallbackAdapterService();
  const hook = new StrideWebhookService(gateway, undefined, { get: () => 'test' } as never);
  const inbound = normalize.normalizeCallback({
    orgId: d.corps[2].corpId,
    groupId: 'group',
    token: 'test',
    botId: 'bot',
    imBotId: 'bot2',
    chatId: 'stride_chat_1',
    imContactId: 'customer_wxid',
    externalUserId: 'ext_customer_1',
    messageType: MessageType.TEXT,
    messageId: 'original',
    timestamp: String(Date.now()),
    source: MessageSource.MOBILE_PUSH,
    contactType: ContactType.PERSONAL_WECHAT,
    payload: { text: '请问还在招吗' },
  });
  expect(inbound).not.toBeNull();
  expect(inbound?.isSelf).toBe(false);
  await hook.handleMessage(inbound!);
  expect(db.get('original')).toMatchObject({
    chat_id: 'stride_chat_1',
    im_contact_id: 'customer_wxid',
    role: 'user',
    is_self: false,
    external_user_id: 'ext_customer_1',
  });
  expect(enqueue).toHaveBeenCalledTimes(1);

  const selfEcho = normalize.normalizeCallback({
    orgId: d.corps[2].corpId,
    groupId: 'group',
    token: 'test',
    botId: 'bot',
    imBotId: 'bot2',
    chatId: 'stride_chat_1',
    imContactId: 'bot2',
    externalUserId: 'hr01',
    isSelf: true,
    coworker: true,
    messageType: MessageType.TEXT,
    messageId: 'stride_self_1',
    externalRequestId: 'cake_req_1',
    timestamp: String(Date.now()),
    source: MessageSource.API_SEND,
    contactType: ContactType.ENTERPRISE_WECHAT,
    payload: { text: '在招的' },
  });
  expect(selfEcho).not.toBeNull();
  await hook.handleMessage(selfEcho!);
  expect(db.get('stride_self_1')).toMatchObject({
    chat_id: 'stride_chat_1',
    im_contact_id: 'customer_wxid',
    role: 'assistant',
    is_self: true,
  });
  expect(enqueue).toHaveBeenCalledTimes(1);
});
it('正式账号无需出现在 Stride 名单，成员停用、暂停仍拦截', async () => {
  const d = directory();
  const pause = jest.fn(async () => ({ paused: false }));
  const roster = jest.fn();
  const gate = new ActionPermitService(
    { getChatPause: pause } as never,
    { getAiReplyEnabled: async () => true } as never,
    { matchBlacklisted: async () => false } as never,
    { getConfiguredBotList: roster } as never,
    { read: async () => d } as never,
  );
  const check = async () =>
    (await gate.evaluate({ botImId: 'bot0', chatId: 'chat', action: PERMITTED_ACTION.REPLY }))
      .allowed;
  expect(await check()).toBe(true);
  expect(roster).not.toHaveBeenCalled();
  pause.mockResolvedValueOnce({ paused: true });
  expect(await check()).toBe(false);
  d.accounts[0].memberActive = false;
  expect(await check()).toBe(false);
});
it('同文按账号唯一选路，变更后拦截旧投递，桌面正常返回也不能当作受理', async () => {
  const d = directory();
  const stride = jest.fn(),
    desktop = jest.fn();
  let frozen = deliveryFor(d, 'bot0', 'shared');
  const query = {
    eq: () => query,
    select: () => query,
    abortSignal: () => query,
    single: async () => ({ data: { wecom_route: frozen } }),
  };
  const verifyOwnership = jest.fn(async () => true);
  const routing = new WecomDelivery(
    { read: async () => d } as never,
    { getSupabaseClient: () => ({ from: () => query }) } as never,
    { verifyOwnership },
  );
  const router = new ChannelRouter(
    [{ connectionId: STRIDE_PRIMARY_CONNECTION, sendText: stride } as never],
    STRIDE_PRIMARY_CONNECTION,
    routing,
    () => ({ sendText: desktop }) as never,
  );
  const send = (i: number) =>
    runForTenant('shared', () =>
      router.sendText(i === 0 ? d.corps[0].archiveConnectionId : STRIDE_PRIMARY_CONNECTION, {
        ...(i === 2 && { strideTarget: { imBotId: 'bot2', imContactId: 'verified-native' } }),
        imBotId: d.accounts[i].imBotId,
        text: 'same',
        attempt: {
          turn: { corpId: d.corps[i].corpId, recovery: { tenantId: 'shared' } },
          recheck: async () => true,
          dispatchUntil: new Date(Date.now() + 10000).toISOString(),
        },
      } as unknown as TextCommand),
    );
  await expect(send(0)).rejects.toMatchObject({ unknownResult: true });
  d.accounts[0].channel = 'wecom-stride';
  d.accounts[0].revision++;
  await expect(send(0)).rejects.toThrow('unverified');
  frozen = deliveryFor(d, 'bot2', 'shared');
  await send(2);
  verifyOwnership.mockResolvedValueOnce(false);
  await expect(send(2)).rejects.toThrow('unverified');
  verifyOwnership.mockImplementationOnce(async () => {
    d.accounts[2].hostingEnabled = false;
    return true;
  });
  await expect(send(2)).rejects.toThrow('unverified');
  expect(stride).toHaveBeenCalledTimes(1);
  expect(stride).toHaveBeenCalledWith(expect.objectContaining({ imContactId: 'verified-native' }));
  expect(desktop).toHaveBeenCalledTimes(1);
});

it('关闭托管仍可先核验只读目标，不能领写任务。撤销成员后读写都停止', () => {
  const d = directory(),
    a = d.accounts[1];
  expect(observationFor(d, a.imBotId, a.tenantId)?.channel).toBe('wecom-peashot');
  expect(() => deliveryFor(d, a.imBotId, a.tenantId)).toThrow('disabled');
  a.memberActive = false;
  expect(() => observationFor(d, a.imBotId, a.tenantId)).toThrow('disabled');
});

it('开关读取失败仍保存，恢复后不追发。已迁移的小组回调严格核验目录主体', async () => {
  const { gateway, db, runtime, d, enqueue } = services();
  const m = official(d);
  const sync = jest.spyOn(runtime, 'syncSnapshot').mockRejectedValueOnce(new Error('fixture'));
  await gateway.accept(m);
  sync.mockRestore();
  await gateway.accept(m);
  expect(db.get(m.messageId).ingress_pending).toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
  const group = {
    ...official(d, 2),
    archive: undefined,
    orgId: 'group_callback_org',
    connectionId: STRIDE_PRIMARY_CONNECTION,
    source: MessageSource.MOBILE_PUSH,
    [VERIFIED_HOSTING_ROUTE]: { connectionId: STRIDE_PRIMARY_CONNECTION, verifiedCorpId: 'wrong' },
  };
  await expect(gateway.accept(group)).rejects.toThrow('invalid_stride_corp');
  group[VERIFIED_HOSTING_ROUTE].verifiedCorpId = d.corps[2].corpId;
  await gateway.accept(group);
  expect(enqueue.mock.calls[0][0].orgId).toBe(d.corps[2].corpId);
});

it('目录只合并在途 RPC，完成或失败后立即回源', async () => {
  const data = directory();
  const abortSignal = jest.fn().mockResolvedValue({ data });
  const rpc = jest.fn(() => ({ abortSignal }));
  const reader = new WecomDirectoryService({ getSupabaseClient: () => ({ rpc }) } as never);
  const first = reader.read();
  expect(reader.read()).toBe(first);
  await first;
  expect(rpc).toHaveBeenCalledTimes(1);
  abortSignal.mockRejectedValueOnce(new Error('offline'));
  await expect(reader.read()).rejects.toThrow('offline');
  await reader.read();
  expect(rpc).toHaveBeenCalledTimes(3);
  expect(rpc).toHaveBeenCalledWith('wecom_channel_directory');
});

it.each(['table', 'bot', 'credential', 'member', 'corp'])(
  '目录缺失或关系冲突时不回落未迁移路径 %s',
  async (kind) => {
    const d = directory();
    if (kind === 'bot') d.accounts[1].imBotId = d.accounts[0].imBotId;
    if (kind === 'credential') d.corps[1].credentialRef = d.corps[0].credentialRef;
    if (kind === 'member') d.accounts[1].memberId = d.accounts[0].memberId;
    if (kind === 'corp') d.corps.pop();
    const rpc = jest.fn(() => ({
      abortSignal: async () => (kind === 'table' ? { error: { code: '42P01' } } : { data: d }),
    }));
    const db = { getSupabaseClient: () => ({ rpc }) } as never;
    const read = new WecomDirectoryService(db);
    const route = new WecomDelivery(read, db, { verifyOwnership: async () => false });
    await expect(
      runForTenant('shared', () =>
        route.choose(STRIDE_PRIMARY_CONNECTION, { imBotId: 'unregistered' } as TextCommand),
      ),
    ).rejects.toThrow('wecom_route_unverified');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('wecom_channel_directory');
  },
);

it.each([true, false])(
  '双来源的独立消息号保留历史，只有选定渠道能触发，官方先到=%s',
  async (archiveFirst) => {
    const { d, gateway, db, append, enqueue } = services();
    const hook = new StrideWebhookService(gateway, undefined, { get: () => 'test' } as never);
    for (const i of [0, 2]) {
      const original = official(d, i, 'archive-' + i);
      const callback = () =>
        hook.handleMessage({
          ...original,
          messageId: 'platform-' + i,
          token: 'test',
          source: MessageSource.MOBILE_PUSH,
        });
      const archive = () => gateway.accept({ ...original });
      for (const read of archiveFirst
        ? [archive, callback, archive, callback]
        : [callback, archive, callback, archive])
        await read();
      expect(db.has(original.messageId)).toBe(true);
      expect(db.has('platform-' + i)).toBe(i === 2);
    }
    expect(db.size).toBe(3);
    expect(append).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenCalledTimes(2);
    const sameText = official(d, 0, 'different-id');
    await gateway.accept(sameText);
    expect(db.size).toBe(4);
    const unbound = official(d, 0, 'not-bound');
    d.accounts[0].memberId = undefined;
    await gateway.accept(unbound);
    await hook.handleMessage({ ...sameText, token: 'test', messageId: 'unbound-stride' });
    expect(db.size).toBe(5);
    expect(enqueue).toHaveBeenCalledTimes(3);
  },
);

it('停托仍保存来信和己方，绑定前旧存档重放不重复、不追发', async () => {
  const { d, gateway, db, enqueue } = services();
  await gateway.accept(official(d, 1, 'off'));
  await gateway.accept(official(d, 1, 'mine', 'send', true));
  const old = official(d, 1, 'late');
  d.accounts[1].effectiveAt = new Date(Date.now() + 1000).toISOString();
  await gateway.accept(old);
  await gateway.accept(old);
  expect(db.size).toBe(3);
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([true, false])(
  '两个入口提供同一上游消息号，历史与调度均一次，官方先到=%s',
  async (first) => {
    const { d, gateway, db, enqueue } = services();
    const hook = new StrideWebhookService(gateway, undefined, { get: () => 'test' } as never);
    const original = official(d, 2, 'shared-upstream');
    const archive = () => gateway.accept({ ...original });
    const stride = () =>
      hook.handleMessage({
        ...original,
        messageId: 'shared-upstream',
        token: 'test',
        source: MessageSource.MOBILE_PUSH,
      });
    for (const read of first
      ? [archive, stride, archive, stride]
      : [stride, archive, stride, archive])
      await read();
    expect(db.size).toBe(1);
    expect([...db.values()][0]).toMatchObject({
      upstream_msgid: 'shared-upstream',
      stride_chat_id: original.chatId,
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const queued = enqueue.mock.calls[0][0];
    expect(queued.messageId).toBe(first ? original.messageId : 'shared-upstream');
    expect(queued.acceptedScope.sourceMessageId).toBe(first ? 'shared-upstream' : undefined);
    expect(db.has(queued.messageId)).toBe(true);
  },
);

function firstContact() {
  const ctx = services();
  const archive = official(ctx.d, 2, 'first-upstream');
  const hook = new StrideWebhookService(ctx.gateway, undefined, { get: () => 'test' } as never);
  const stride = (externalUserId?: string, text?: string, messageId = 'first-upstream') =>
    hook.handleMessage({
      ...archive,
      messageId,
      chatId: 'native-chat',
      imContactId: 'native-contact',
      externalUserId,
      ...(text && { payload: { text } }),
      token: 'test',
      source: MessageSource.MOBILE_PUSH,
    });
  return { ...ctx, archive, stride };
}

it('Stride 缺外部号先到，官方存档补齐同一条来信，重放不另建会话', async () => {
  const { gateway, archive, stride, db, enqueue, rpc } = firstContact();
  await stride();
  expect(db.get('first-upstream').external_user_id).toBeUndefined();
  expect(rpc).toHaveBeenCalledWith('wecom_conversation', {
    p_tenant: 'shared',
    p_bot: 'bot2',
    p_external: null,
    p_chat: 'native-chat',
    p_contact: 'native-contact',
    p_is_stride: true,
  });
  await gateway.accept({ ...archive });
  expect(rpc).toHaveBeenLastCalledWith(
    'wecom_conversation',
    expect.objectContaining({ p_external: 'ext', p_is_stride: false }),
  );
  await gateway.accept({ ...archive });
  await stride();
  await stride('ext');
  await expect(stride('ext', 'different text')).rejects.toThrow('inbound_identity_conflict');
  await expect(stride('different')).rejects.toThrow('inbound_identity_conflict');
  expect(db.size).toBe(1);
  expect(db.get('first-upstream')).toMatchObject({
    external_user_id: 'ext',
    chat_id: 'native-chat',
    upstream_msgid: 'first-upstream',
    archive_seq: archive.archive.seq,
  });
  expect(enqueue).toHaveBeenCalledTimes(1);
});

it('缺号首条入队中断，存档尚未到达时可用恢复的客户资料按原摘要重领', async () => {
  const { gateway, archive, stride, db, enqueue } = firstContact();
  enqueue.mockRejectedValueOnce(new Error('queue_unavailable'));
  await expect(stride()).rejects.toThrow('queue_unavailable');
  const row = db.get('first-upstream');
  expect(row.ingress_pending).toBe(true);
  await expect(stride('ext', 'changed')).rejects.toThrow('inbound_identity_conflict');
  await stride('ext');
  await stride('ext');
  expect(row.ingress_pending).toBe(false);
  expect(row.external_user_id).toBeUndefined();
  expect(row.upstream_msgid).toBeUndefined();
  await gateway.accept({ ...archive });
  await stride('ext');
  expect(row.external_user_id).toBe('ext');
  expect(db.size).toBe(1);
  expect(enqueue).toHaveBeenCalledTimes(2);
});

it('官方存档先到，Stride 用原消息号查到外部号，沿用存档会话与主键', async () => {
  const { gateway, archive, stride, history, db, enqueue, rpc } = firstContact();
  await gateway.accept({ ...archive });
  const lookup = jest.spyOn(history, 'archivedExternalUserId');
  rpc.mockImplementationOnce(() => ({
    abortSignal: async () => ({
      data: { chatId: archive.chatId, imContactId: archive.imContactId },
    }),
  }));
  await stride();
  expect(lookup).toHaveBeenCalledWith(
    'shared',
    'bot2',
    'user',
    archive.messageId,
    'first-upstream',
  );
  expect(rpc).toHaveBeenLastCalledWith(
    'wecom_conversation',
    expect.objectContaining({ p_external: 'ext', p_is_stride: true, p_chat: 'native-chat' }),
  );
  expect(db.size).toBe(1);
  expect(db.get(archive.messageId)).toMatchObject({
    chat_id: archive.chatId,
    stride_chat_id: 'native-chat',
    stride_im_contact_id: 'native-contact',
  });
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0][0]).toMatchObject({
    chatId: archive.chatId,
    messageId: archive.messageId,
    externalUserId: 'ext',
    acceptedScope: { sourceMessageId: 'first-upstream' },
  });
});

it('Stride 等待消息锁时存档先落库，取锁后再解析会话和排队身份', async () => {
  const { gateway, archive, stride, history, db, enqueue } = firstContact();
  const lookup = jest.spyOn(history, 'archivedExternalUserId');
  const conversation = jest.spyOn(history, 'conversation');
  jest.spyOn(history, 'withInboundLock').mockImplementationOnce(async (id, work) => {
    expect(id).toBe(archive.archive.msgid);
    expect(lookup).not.toHaveBeenCalled();
    expect(conversation).not.toHaveBeenCalled();
    await gateway.accept({ ...archive });
    conversation.mockResolvedValueOnce({
      chatId: archive.chatId,
      imContactId: archive.imContactId,
    });
    await work();
  });
  await stride();
  expect(history.withInboundLock).toHaveBeenCalledTimes(2);
  expect(conversation).toHaveBeenLastCalledWith(
    'shared',
    'bot2',
    'ext',
    'native-chat',
    'native-contact',
    true,
  );
  expect([...db.keys()]).toEqual([archive.messageId]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0][0]).toMatchObject({
    chatId: archive.chatId,
    messageId: archive.messageId,
    externalUserId: 'ext',
  });
});

it('首次存档点查失败时写前仍核对对端，拒绝另起历史，重试只入队一次', async () => {
  const { gateway, archive, stride, history, db, enqueue, fail } = firstContact();
  await gateway.accept({ ...archive });
  const lookup = history.archivedExternalUserId.bind(history);
  jest.spyOn(history, 'archivedExternalUserId').mockImplementationOnce(async (...args) => {
    fail(true);
    try {
      return await lookup(...args);
    } finally {
      fail(false);
    }
  });
  await expect(stride()).rejects.toThrow('inbound_lookup_failed');
  expect([...db.keys()]).toEqual([archive.messageId]);
  expect(enqueue).not.toHaveBeenCalled();
  jest.spyOn(history, 'conversation').mockResolvedValueOnce({
    chatId: archive.chatId,
    imContactId: archive.imContactId,
  });
  await stride();
  expect([...db.keys()]).toEqual([archive.messageId]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0][0].messageId).toBe(archive.messageId);
});

it('第二条来信已带号，迟到的首条存档命中同一会话时只关联存档，不改写首条身份', async () => {
  const { gateway, archive, stride, history, db, enqueue } = firstContact();
  await stride();
  await stride('ext', 'second', 'second-upstream');
  jest.spyOn(history, 'conversation').mockResolvedValue({
    chatId: 'native-chat',
    imContactId: 'native-contact',
    externalUserId: 'ext',
  });
  await gateway.accept({ ...archive });
  await gateway.accept({ ...archive });
  await stride();
  expect([...db.keys()]).toEqual(['first-upstream', 'second-upstream']);
  expect(db.get('first-upstream')).toMatchObject({
    upstream_msgid: 'first-upstream',
    archive_seq: archive.archive.seq,
  });
  expect(db.get('first-upstream').external_user_id).toBeUndefined();
  expect(db.get('second-upstream').external_user_id).toBe('ext');
  expect(enqueue).toHaveBeenCalledTimes(2);
});

it('官方会话号与输入相同但已有来信，不能给另一条原生会话补号', async () => {
  const { d, gateway, archive, stride, db } = firstContact();
  const prior = official(d, 2, 'prior');
  expect(prior.chatId).toBe(archive.chatId);
  await gateway.accept(prior);
  await stride();
  await gateway.accept({ ...archive });
  expect(db.get('first-upstream').external_user_id).toBeUndefined();
  expect(db.get(archive.messageId)).toMatchObject({
    external_user_id: 'ext',
    chat_id: prior.chatId,
    im_contact_id: prior.imContactId,
  });
});

it.each(['existing', 'pending', 'conflict'])(
  '不把存档身份写入不匹配或已隔离的 Stride 行 %s',
  async (kind) => {
    const { gateway, archive, stride, history, db } = firstContact();
    await stride();
    const row = db.get('first-upstream');
    if (kind === 'existing')
      jest
        .spyOn(history, 'conversation')
        .mockResolvedValueOnce({ chatId: 'older', imContactId: 'known' });
    if (kind === 'pending') row.history_only_reason = 'wecom_identity_pending';
    if (kind === 'conflict') row.external_user_id = 'different';
    const before = { ...row };
    await gateway.accept({ ...archive });
    expect(db.get('first-upstream')).toEqual(before);
    expect(db.get(archive.messageId).external_user_id).toBe('ext');
  },
);

it('按存档主键反查必须逐项匹配租户、账号、方向和上游消息号，查询失败不猜测', async () => {
  const { gateway, archive, history, db, fail } = firstContact();
  await gateway.accept({ ...archive });
  const lookup = () =>
    history.archivedExternalUserId('shared', 'bot2', 'user', archive.messageId, 'first-upstream');
  const row = db.get(archive.messageId);
  for (const mismatch of [
    { tenant_id: 'other' },
    { im_bot_id: 'other' },
    { role: 'assistant' },
    { upstream_msgid: 'other' },
    { external_user_id: null },
    { history_only_reason: 'wecom_identity_pending' },
  ]) {
    db.set(archive.messageId, { ...row, ...mismatch });
    await expect(lookup()).resolves.toBeUndefined();
  }
  db.set(archive.messageId, row);
  fail(true);
  await expect(lookup()).resolves.toBeUndefined();
});

it.each([
  ['text', MessageType.TEXT, { content: '明天' }, { text: '明天' }],
  ['image', MessageType.IMAGE, { sdkfileid: 'img' }, { url: 'https://example.invalid/image' }],
  [
    'voice',
    MessageType.VOICE,
    { sdkfileid: 'v', play_length: 4, text: '可以' },
    { voiceUrl: 'https://example.invalid/voice', text: '可以', duration: 4 },
  ],
  [
    'file',
    MessageType.FILE,
    { sdkfileid: 'f', filename: '简历.pdf', filesize: 42 },
    { fileUrl: 'https://example.invalid/file', name: '简历.pdf', size: 42 },
  ],
  [
    'location',
    MessageType.LOCATION,
    { title: '门店', address: '上海', latitude: 31, longitude: 121 },
    { name: '门店', address: '上海', latitude: '31', longitude: '121' },
  ],
  [
    'emotion',
    MessageType.EMOTION,
    { sdkfileid: 'emoji' },
    { imageUrl: 'https://example.invalid/emotion' },
  ],
  [
    'weapp',
    MessageType.MINI_PROGRAM,
    { title: '职位', description: '岗位' },
    { title: '职位', description: '岗位' },
  ],
] as const)(
  '两种 Stride 回调与官方 %s 的内容、历史和回复资格对齐',
  async (kind, type, body, stridePayload) => {
    const { d, gateway, db, enqueue } = services();
    const c = d.corps[0];
    const [row] = archivePage.parse([
      {
        seq: '9',
        msgid: 'msg',
        msgtime: Date.now(),
        roomid: '',
        action: 'send',
        from: 'ext',
        tolist: ['hr01'],
        msgtype: kind,
        [kind]: body,
      },
    ]);
    const m = officialMessage(
      row,
      identify(c, d.accounts, row),
      {
        external_contact: {
          name: 'demo',
          external_userid: 'ext',
          avatar: 'https://example.invalid/icon',
          type: 1,
        },
        follow_user: [{ userid: 'hr01' }],
      },
      false,
    );
    const normalize = new MessageCallbackAdapterService();
    const common = {
      token: 'valid-token',
      chatId: 'chat',
      contactName: 'guest',
      isSelf: false,
      botId: 'bot',
      source: MessageSource.MOBILE_PUSH,
      contactType: ContactType.PERSONAL_WECHAT,
      payload: stridePayload,
      messageId: 'other',
      externalUserId: 'ext',
    };
    const enterprise = normalize.normalizeCallback({
      ...common,
      orgId: c.corpId,
      imBotId: 'bot2',
      messageType: type,
      timestamp: m.timestamp,
      imContactId: 'guest',
    });
    const group = normalize.normalizeCallback({
      data: {
        ...common,
        contactId: 'guest',
        botWxid: 'bot2',
        type,
        timestamp: Number(m.timestamp),
      },
    });
    for (const item of [m, enterprise, group]) {
      expect(item).toMatchObject({ messageType: type, isSelf: false, timestamp: m.timestamp });
      expect(MessageParser.extractContent(item).trim()).not.toEqual('');
    }
    if (type !== MessageType.FILE)
      expect(MessageParser.extractContent(m)).toBe(MessageParser.extractContent(enterprise));
    await gateway.accept(m);
    expect(db.get(m.messageId)).toMatchObject({
      message_type: MessageType[type],
      content: MessageParser.extractContent(m),
      upstream_msgid: 'msg',
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(m.archive.blocker).toBe(false);
  },
);

it.each([true, false])('历史未完成时调度仅限许可通过的新消息，允许回复=%s', async (allow) => {
  const { d, gateway, history, enqueue, markHistoryStored } = services();
  const save = history.receive.bind(history);
  let release: () => void;
  const barrier = new Promise<void>((r) => (release = r));
  jest.spyOn(history, 'receive').mockImplementationOnce(async (...args) => {
    await barrier;
    return save(...args);
  });
  d.accounts[0].hostingEnabled = allow;
  let complete = false;
  const work = gateway.accept(official(d)).then(() => {
    complete = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(history.receive).toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledTimes(allow ? 1 : 0);
  expect(complete).toBe(false);
  expect(markHistoryStored).not.toHaveBeenCalled();
  release();
  await work;
  expect(markHistoryStored).toHaveBeenCalledTimes(allow ? 1 : 0);
  expect(complete).toBe(true);
});

it('外部企微客户保留历史，不触发回复', async () => {
  const { d, gateway, db, enqueue } = services();
  const m = official(d);
  m.contactType = ContactType.ENTERPRISE_WECHAT;
  await gateway.accept(m);
  expect(db.size).toBe(1);
  expect(enqueue).not.toHaveBeenCalled();
});
