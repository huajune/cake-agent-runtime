import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { drawFace } from './desktop.fixture';
import { DesktopHost } from '@channels/adapters/wecom-peashot/desktop-host.service';
import { DesktopLedger } from '@channels/adapters/wecom-peashot/desktop-ledger';
import { ArchiveSync } from '@channels/adapters/wecom-peashot/archive-sync.service';
import { NOT_EXTERNAL_CONTACT } from '@channels/adapters/wecom-peashot/official-api';
import { ArchiveCursor } from '@channels/adapters/wecom-peashot/archive-cursor';
import { PeashotAdapter } from '@channels/adapters/wecom-peashot/peashot.adapter';
import { StrideAddressService } from '@channels/adapters/wecom-stride/stride-addresses.service';
import { StrideSenders } from '@biz/hosting-config/services/stride-senders.service';
import * as http from '@infra/utils/fetch-timeout.util';
import { StrideWebhookService } from '@channels/adapters/wecom-stride/ingress/stride-webhook.service';
import { MessageSource } from '@channels/gateway/contracts/inbound-message';
import { ChannelRouter } from '@channels/gateway/routing/channel-router';
import { WecomDelivery } from '@channels/gateway/routing/wecom-delivery.service';
import type { TextCommand } from '@channels/gateway/contracts/channel-adapter';
import Redis from 'ioredis';
import { RedisStore } from '@/memory/stores/redis.store';
import { buildSessionFactsHashKey } from '@/memory/short-term/session-key';
import {
  BusinessTenantResolver,
  runForTenant,
  tenantMemoryKey,
} from '@infra/supabase/business-tenant';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { ChannelIntakeService } from '@channels/gateway/ingress/channel-intake.service';
import { ChannelGatewayService } from '@channels/gateway/ingress/channel-gateway.service';
import { SimpleMergeService } from '@channels/gateway/runtime/simple-merge.service';
import { ChatMessageRepository } from '@biz/message/repositories/chat-message.repository';
import { ChatSessionService } from '@biz/message/services/chat-session.service';
import { DashboardReplySenders } from '@biz/center-dashboard/dashboard-reply-senders.repository';
import { buildChatHistoryCacheKey } from '@/memory/short-term/chat-history-cache.util';
import {
  classify,
  identify,
  officialMessage,
} from '@channels/adapters/wecom-peashot/archive-message';
import type { InboundMessage } from '@channels/gateway/contracts/inbound-message';

// 只对临时夹具开放，禁用 Supabase 真实地址和身份。队列下游不启动 worker。
const dbPort = Number(process.env.TEST_WECOM_POSTGREST_PORT);
const tls = process.env.TEST_WECOM_TLS_DIR;
const redisPort = Number(process.env.TEST_WECOM_REDIS_PORT);
(dbPort && redisPort && tls ? it : it.skip)(
  '隔离 PostgreSQL / PostgREST / Redis 两主体同客户、入库后中断及聚合确认',
  async () => {
    const instance = randomUUID();
    const url = 'http://127.0.0.1:' + dbPort;
    const client = createClient(url, 'test-only', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input, options) => {
          const target = String(input).replace('/rest/v1/', '/');
          if (!target.startsWith(url + '/')) throw new Error('invalid_target');
          const headers = new Headers(options?.headers);
          headers.delete('authorization');
          return fetch(target, { ...options, headers, redirect: 'error' });
        },
      },
    });
    const db = { getSupabaseClient: () => client, isClientInitialized: () => true } as never;
    const directory = new WecomDirectoryService(db);
    // 夹具入库与本套件启动之间可能经过其他测试。以当前账号重新发送真实心跳。
    const account = (await directory.read()).accounts.find((a) => a.imBotId === 'bot1');
    const actor = (
      await client.from('tenant_members').select('user_id').eq('id', account.memberId).single()
    ).data.user_id;
    await directory.executionHeartbeat(actor, 'bot1', account.revision, true);
    const d = await directory.read();
    expect(d.corps.map((c) => c.corpId).sort()).toEqual(['org1', 'org2']);
    const redis = new Redis(redisPort, '127.0.0.1', {
      keyPrefix: instance + ':',
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    try {
      const memory = {
        eval: (script: string, keys: string[], args: string[]) =>
          redis.eval(script, keys.length, ...keys, ...args),
      };
      const history = new ChatSessionService(new ChatMessageRepository(db), memory as never);
      const runtime = {
        syncSnapshot: async () => {},
        getMergeDelayMs: () => 1000,
        isMessageMergeEnabled: () => true,
        isAiReplyEnabled: () => true,
      } as never;
      const intake = new ChannelIntakeService(
        directory,
        new BusinessTenantResolver(db),
        history,
        runtime,
        { validate: async () => ({ pass: true }) } as never,
      );
      const add = jest.fn(async () => {});
      const merge = new SimpleMergeService(
        {
          rpush: redis.rpush.bind(redis),
          expire: redis.expire.bind(redis),
          setex: redis.setex.bind(redis),
          llen: redis.llen.bind(redis),
          lrange: redis.lrange.bind(redis),
          ...memory,
        } as never,
        runtime,
        { markQueueAdd: async () => {} } as never,
        { add } as never,
        {} as never,
      );
      let crash = true;
      const filter = {
        execute: async (m: InboundMessage, checked?: { historyOnly?: boolean }) => {
          if (crash) {
            crash = false;
            throw new Error('interrupt');
          }
          return { shouldDispatch: !m.isSelf && !checked?.historyOnly };
        },
      };
      const gateway = new ChannelGatewayService(
        merge,
        {} as never,
        filter as never,
        { markHistoryStored: async () => {} } as never,
        {} as never,
        runtime,
        intake,
      );
      function message(i: number, seq: string, self = false, customer: string = instance) {
        const corp = d.corps.find((c) => c.corpId === 'org' + i);
        const [from, to] = self ? ['hr01', customer] : [customer, 'hr01'];
        const row = {
          seq,
          msgid: instance + seq,
          msgtype: 'text',
          action: 'send',
          msgtime: Date.now(),
          roomid: '',
          from,
          tolist: [to],
          text: { content: 'synthetic' + seq },
        };
        return officialMessage(
          row,
          identify(corp, d.accounts, row),
          {
            external_contact: {
              name: 'fixture',
              type: 1,
              external_userid: customer,
              avatar: 'https://example.invalid/avatar',
            },
            follow_user: [{ userid: 'hr01' }],
          },
          false,
        );
      }
      const one = message(1, '9007199254740995'),
        two = message(1, '9007199254740996'),
        other = message(2, '9007199254740995'),
        self = message(1, '9007199254740997', true);
      const cache = (m: InboundMessage) =>
        runForTenant('henan', () => buildChatHistoryCacheKey(m.chatId));
      for (const m of [one, other]) await redis.rpush(cache(m), 'warm');
      await expect(gateway.accept(one)).rejects.toThrow('interrupt');
      for (const m of [one, other, two, one, two, other, self, self]) await gateway.accept(m);
      const { data, error } = await client
        .from('chat_messages')
        .select('channel_type,tenant_id,ingress_pending,message_id,role,archive_seq')
        .in(
          'message_id',
          [one, two, other, self].map((m) => m.messageId),
        );
      expect(error).toBeNull();
      expect(data).toHaveLength(4);
      expect(data.filter((r) => r.role === 'user')).toHaveLength(3);
      expect(
        data.every(
          (r) =>
            r.tenant_id === 'henan' && r.channel_type === 'wecom-peashot' && !r.ingress_pending,
        ),
      ).toBe(true);
      expect(data.filter((r) => r.archive_seq === '9007199254740995')).toHaveLength(2);
      expect(add).toHaveBeenCalledTimes(2);
      expect(await redis.llen(cache(one))).toBe(4);
      expect(await redis.llen(cache(other))).toBe(2);
      const replySenders = new DashboardReplySenders(db);
      const chatDetail = async () => {
        const data = await runForTenant('henan', () => history.getChatSessionMessages(one.chatId));
        return replySenders.annotate({ success: true, data }, 'henan');
      };
      await expect(chatDetail()).resolves.toMatchObject({
        data: {
          messages: expect.arrayContaining([
            expect.objectContaining({
              messageId: self.messageId,
              source: 'UNKNOWN',
              replySender: 'human',
            }),
          ]),
        },
      });
      const queue = one.acceptedScope.queueKey;
      // 模拟已经 RPUSH、尚未收到 Bull 创建确认的重试。直接核对物理列表，不能只看去重后的视图。
      await merge.addMessage({ ...one, _receivedAtMs: Date.now() });
      expect(await redis.llen('wecom:message:pending:' + queue)).toBe(2);
      const { messages } = await merge.claimPendingSnapshot(queue);
      expect(messages.map((m) => m.messageId)).toEqual([one.messageId, two.messageId]);
      expect((await merge.claimPendingSnapshot(other.acceptedScope.queueKey)).messages).toEqual([]);
      await merge.ackPendingMessageIds(
        queue,
        messages.map((m) => m.messageId),
      );
      expect((await merge.claimPendingSnapshot(queue)).messages).toEqual([]);
      // 用实际持久化的消息和回复账本运行，岗位编排与模型以一段已审核文本替代。
      const incoming = message(1, '9007199254740998');
      await gateway.accept(incoming);
      const admin = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const text = 'fixture-' + instance;
      const contact = incoming.imContactId;
      const due = new Date(Date.now() + 45000).toISOString();
      const key = {
        corp_id: 'org1',
        account_id: 'bot1',
        chat_id: incoming.chatId,
        logical_turn_id: instance,
      };
      const recovery = { tenantId: 'henan', replySegments: [text] };
      const inputIds = [incoming.messageId];
      const dataRows = { ...key, input_occurred_at: new Date().toISOString(), mode: 'execute' };
      const req = randomUUID(),
        attempt = randomUUID();
      expect(
        (
          await client.from('agent_reply_turns').insert({
            ...dataRows,
            input_ids: inputIds,
            status: 'planned',
            generation_until: due,
            owner: actor,
            recovery,
          })
        ).error,
      ).toBeNull();
      expect(
        (await client.from('agent_reply_inputs').insert({ ...key, message_id: incoming.messageId }))
          .error,
      ).toBeNull();
      expect(
        (
          await client.from('agent_action_records').insert({
            ...dataRows,
            kind: 'wecom.reply_segment',
            action_id: instance,
            status: 'executing',
            intent: { parameters: { text, index: 0 } },
            request_id: req,
            dispatch_attempt_id: attempt,
            next_check_at: due,
            recovery_deadline: due,
            resource_hash: randomUUID(),
            payload_hash: randomUUID(),
          })
        ).error,
      ).toBeNull();
      const avatarUrl = 'https://example.invalid/avatar';
      const api = {
        api: async () => ({
          customer: async () => ({
            avatarUrl,
            avatarBytes: drawFace().toBuffer('image/png'),
            detail: {
              external_contact: {
                name: 'fixture',
                type: 1,
                external_userid: instance,
                avatar: avatarUrl,
              },
              follow_user: [{ userid: 'hr01' }],
            },
          }),
          archiveConsentTime: async () => 1,
        }),
      };
      const cursor = new ArchiveCursor(memory as never);
      const ledger = new DesktopLedger(db, directory, cursor, api as never);
      const cert = tls + '/test.crt';
      const env = {
        WECOM_DESKTOP_HOST: '127.0.0.1',
        WECOM_DESKTOP_ENABLED: 'true',
        WECOM_DESKTOP_EXECUTE: 'true',
        WECOM_DESKTOP_CERT: cert,
        WECOM_DESKTOP_KEY: tls + '/test.key',
        WECOM_DESKTOP_PORT: process.env.TEST_WECOM_TLS_PORT,
      };
      const get = (k: keyof typeof env) => env[k];
      const host = new DesktopHost({ get, getOrThrow: get } as never, directory, ledger);
      const adapter = new PeashotAdapter(host);
      const stride = jest.fn();
      const router = new ChannelRouter(
        [{ connectionId: 'stride-primary', sendText: stride } as never],
        'stride-primary',
        new WecomDelivery(directory, db, { verifyOwnership: async () => true }),
        adapter.forConnection.bind(adapter),
      );
      const user = {
        memberId: d.accounts.find((a) => a.imBotId === 'bot1').memberId,
        userId: actor,
        organization: 'henan',
      } as never;
      await host.onApplicationBootstrap();
      try {
        await expect(
          host.issue(
            {
              memberId: d.accounts.find((a) => a.imBotId === 'bot1').memberId,
              userId: randomUUID(),
              organization: 'henan',
            } as never,
            { imBotId: 'bot1', deviceId: 'fixture', version: 4 },
          ),
        ).rejects.toThrow('membership_revoked');
        const {
          token,
          expires: _,
          ...base
        } = await host.issue(user, { imBotId: 'bot1', deviceId: 'fixture', version: 4 });
        const socket = new WebSocket(
          'wss://127.0.0.1:' + env.WECOM_DESKTOP_PORT + '/channels/wecom-peashot/desktop',
          { ca: readFileSync(cert), headers: { Authorization: 'Bearer ' + token } },
        );
        await once(socket, 'open');
        const next = async () =>
          JSON.parse(
            String((await once(socket, 'message', { signal: AbortSignal.timeout(5000) }))[0]),
          );
        const send = (f: object) => socket.send(JSON.stringify({ ...base, ...f }));
        send({ type: 'device.register', mode: 'execute' });
        expect((await next()).type).toBe('device.ready');
        // device.ready 只确认注册。必须等服务端真实心跳写完，再派发已冻结的模拟任务。
        const renew = ledger.heartbeat.bind(ledger);
        const confirmed = new Promise<void>((resolve, reject) => {
          jest.spyOn(ledger, 'heartbeat').mockImplementationOnce(async (binding, enabled) => {
            const write = renew(binding, enabled);
            write.then(resolve, reject);
            return write;
          });
        });
        send({ type: 'device.heartbeat', paused: false, loggedIn: true });
        await confirmed;
        const lease = await cursor.acquire('org1');
        await lease.commit(lease.seq, true);
        await lease.release();
        const turn = {
          corpId: 'org1',
          accountId: 'bot1',
          logicalTurnId: instance,
          owner: actor,
          fence: 1,
          chatId: incoming.chatId,
          inputIds,
          recovery,
        };
        const cmd = {
          text,
          imBotId: 'bot1',
          imContactId: contact,
          chatId: turn.chatId,
          token: '',
          externalRequestId: req,
          attempt: {
            turn,
            dispatchUntil: due,
            dispatchAttemptId: attempt,
            actionId: instance,
            index: 0,
            recheck: async () => true,
          },
        } as unknown as TextCommand;
        const dispatch = () => runForTenant('henan', () => router.sendText('archive1', cmd));
        // 无关员工的存档页使首次派单检查失效，随后读到空页。同一尝试须能继续。
        const page = await cursor.acquire('org1');
        await page.behind();
        const readFresh = cursor.fresh.bind(cursor);
        const firstCheck = jest
          .spyOn(cursor, 'fresh')
          .mockImplementationOnce(async (corp, revision) => {
            const fresh = await readFresh(corp, revision);
            await page.commit(page.seq, true);
            await page.release();
            return fresh;
          });
        const outcome = dispatch().catch((e) => e);
        const frame = await Promise.race([next(), outcome]);
        expect(frame).toMatchObject({ type: 'task.dispatch', task: { text } });
        await expect(firstCheck.mock.results[0].value).resolves.toBe(false);
        firstCheck.mockRestore();
        const ids = { externalRequestId: req, dispatchAttemptId: attempt };
        send({ ...ids, type: 'task.prepared', draftMatches: true, targetMatches: true });
        const permit = await Promise.race([next(), outcome]);
        expect(permit.type).toBe('task.commit');
        const evidence = async () =>
          (
            await client
              .from('agent_action_records')
              .select('wecom_permit,wecom_desktop_evidence,wecom_receipt_id')
              .eq('action_id', instance)
              .single()
          ).data;
        expect((await evidence()).wecom_permit.permit).toBe(permit.permitId);
        socket.terminate();
        expect(await outcome).toMatchObject({ unknownResult: true, retryable: false });
        expect((await evidence()).wecom_desktop_evidence.outcome).toBe('disconnected');
        await expect(dispatch()).rejects.toThrow(/already_attempted|wecom_route_unverified/);
        // 第一主体有未结动作，同时持有三条读取租约。开关第三主体不能影响前两个。
        const third = {
          corpId: 'org3',
          archiveConnectionId: 'archive3',
          name: 'third',
          credentialRef: 'key3',
          revision: 1,
        };
        const setThird = async (revision: number, active: boolean) => {
          const result = await client.from('system_config').upsert({
            key: 'wecom_corp:' + third.corpId,
            value: {
              name: third.name,
              archiveConnectionId: third.archiveConnectionId,
              revision: revision + 1,
              ...(active && { credentialRef: third.credentialRef }),
            },
          });
          expect(result.error).toBeNull();
          return directory.read();
        };
        const enabled = await setThird(third.revision, true);
        const leases = await Promise.all(['org1', 'org2', 'org3'].map((id) => cursor.acquire(id)));
        try {
          await Promise.all(leases.map((item, i) => item.commit(String(i + 1), false)));
          const pending = await evidence();
          const disabled = await setThird(third.revision + 1, false);
          const unchanged = (directory: typeof enabled) =>
            directory.accounts.filter((a) => a.corpId !== 'org3');
          expect(unchanged(disabled)).toEqual(unchanged(enabled));
          expect(await evidence()).toEqual(pending);
          await Promise.all(leases.slice(0, 2).map((item, i) => item.commit(String(i + 1), true)));
          expect(await redis.mget('wecom:archive:seq:{org1}', 'wecom:archive:seq:{org2}')).toEqual([
            '1',
            '2',
          ]);
          const page = jest.fn(async () => []);
          const sync = new ArchiveSync(
            { get: () => 'true' } as never,
            directory,
            cursor,
            { page } as never,
            gateway,
          );
          await leases[2].release();
          await sync.wake(enabled.corps.find((c) => c.corpId === 'org3'));
          expect(page).not.toHaveBeenCalled();
          await sync.onModuleDestroy();
        } finally {
          await Promise.all(leases.map((item) => item.release()));
        }
        const response = message(1, '9007199254740999', true);
        response.payload = { text };
        await gateway.accept(response);
        expect((await evidence()).wecom_receipt_id).toBeNull();
        await expect(chatDetail()).resolves.toMatchObject({
          data: {
            messages: expect.not.arrayContaining([
              expect.objectContaining({
                messageId: response.messageId,
                replySender: expect.any(String),
              }),
            ]),
          },
        });
        const ack = {
          corpId: 'org1',
          requestId: req,
          attemptId: attempt,
          messageId: response.messageId,
          verifiedOriginalAttempt: true,
        };
        for (let i = 0; i < 2; i++)
          await expect(directory.confirm(admin, ack)).resolves.toEqual({ recorded: true });
        expect((await evidence()).wecom_receipt_id).toBe(response.messageId);
        const proof = await client
          .from('agent_action_evidence')
          .select('action_id')
          .eq('action_id', instance);
        expect(proof.error).toBeNull();
        expect(proof.data).toHaveLength(1);
        expect(stride).not.toHaveBeenCalled();
      } finally {
        await host.onModuleDestroy();
      }

      // 同一数据库和队列，走 Stride 真正入口。身份目录和外发 API 均为隔离替身。
      const webhook = new StrideWebhookService(gateway, undefined, {
        get: () => 'fixture',
      } as never);
      const original = {
        ...message(1, '9007199254741000'),
        orgId: 'org1',
        imBotId: 'stride1',
        botId: 'stride1',
        chatId: 'legacy-' + instance,
        messageId: 'legacy-' + instance,
        token: 'fixture',
        source: MessageSource.MOBILE_PUSH,
      };
      const before = add.mock.calls.length;
      await webhook.handleMessage({ ...original });
      await webhook.handleMessage({ ...original });
      await webhook.handleMessage({
        ...original,
        isSelf: true,
        messageId: 'legacy-self-' + instance,
      });
      expect(add.mock.calls.length - before).toBe(1);
      await runForTenant('henan', () =>
        router.sendText('stride-primary', {
          imBotId: 'stride1',
          chatId: original.chatId,
          strideTarget: { imBotId: 'stride1', imContactId: original.imContactId },
          text,
          token: 'fixture',
        } as TextCommand),
      );
      expect(stride).toHaveBeenCalledTimes(1);
      const pauseGroup = async (paused: boolean) => {
        const result = await client.rpc('set_hosting_group_blacklisted', {
          p_group_id: 'g',
          p_blacklisted: paused,
        });
        expect(result.error).toBeNull();
      };
      await pauseGroup(true);
      const disabled = {
        ...original,
        messageId: 'disabled-' + instance,
        timestamp: String(Date.now()),
      };
      await webhook.handleMessage({ ...disabled });
      expect(add.mock.calls.length - before).toBe(1);
      const rows = await client
        .from('chat_messages')
        .select('channel_type,message_id,ingress_pending')
        .eq('chat_id', original.chatId);
      expect(rows.error).toBeNull();
      expect(rows.data).toHaveLength(3);
      expect(rows.data.every((r) => r.channel_type === 'wecom-stride' && !r.ingress_pending)).toBe(
        true,
      );
      const oldView = jest.fn((name: string) => {
        if (name !== 'tenant_visible_chat_messages') throw new Error('tenant_filter_missing');
        return client.from('legacy_tenant_chat_fixture');
      });
      const oldHistory = new ChatMessageRepository({
        isClientInitialized: () => true,
        getSupabaseClient: () => ({ from: oldView }),
      } as never);
      const details = (tenant: string) =>
        runForTenant(tenant, () => oldHistory.getChatHistoryDetail(original.chatId));
      const visible = await details('henan');
      expect(visible).toHaveLength(3);
      expect(visible.every((m) => m.channelType === 'wecom-stride')).toBe(true);
      expect(oldView).toHaveBeenCalledTimes(2);
      expect(await details('headquarters')).toEqual([]);
      const ownership = { verifyOwnership: async () => true };
      await pauseGroup(false);
      await webhook.handleMessage({ ...disabled });
      expect(add.mock.calls.length - before).toBe(1);
      for (let i = 0; i < 2; i++) {
        const sync = await client.rpc('sync_hosting_directory', {
          p_connection_id: 'stride-primary',
          p_started_at: new Date().toISOString(),
          p_groups: [{ id: 'g', name: 'Group' }],
          p_bots: [
            { id: 'stride1', group_id: 'g', corp_id: 'org1', employee_user_id: 'hr02' },
            { id: 'stride2', group_id: 'g', corp_id: 'org1', employee_user_id: 'hr03' },
          ],
        });
        expect(sync.error).toBeNull();
      }
      const final = await directory.read();
      expect(final.accounts.find((a) => a.imBotId === 'stride2')).toMatchObject({
        strideVerified: true,
        hostingEnabled: true,
      });
      expect(final.accounts.find((a) => a.imBotId === 'bot1')).toMatchObject({
        memberId: d.accounts.find((a) => a.imBotId === 'bot1').memberId,
        hostingEnabled: false,
      });
      // B 从 PeaShot 切到 Stride 后再切回。使用同一个数据库、PostgREST、Redis 和正式 Gateway。
      const factsKey = (m: InboundMessage) =>
        buildSessionFactsHashKey(m.memoryCorpId, m.imContactId, m.chatId);
      const facts = { presentedJobs: 'fixture-job', collectionForm: 'fixture-form' };
      const keyBefore = runForTenant('henan', () => tenantMemoryKey(factsKey(other)));
      const store = new RedisStore({ hgetall: redis.hgetall.bind(redis) } as never);
      await redis.hset(keyBefore, facts);
      await redis.pexpire(keyBefore, 60000);
      const switchCount = add.mock.calls.length;
      const bindB = async (p_peashot: object) => {
        const result = await client.rpc('save_hosting_bindings', {
          p_connection_id: 'stride-primary',
          p_actor: admin,
          p_member_id: '22222222-2222-4222-8222-222222222222',
          p_tenant: 'henan',
          p_peashot,
        });
        expect(result.error).toBeNull();
      };
      const switchB = async (channel: string, hostingEnabled = false) => {
        const current = (await directory.read()).accounts.find((a) => a.imBotId === 'bot2');
        const result = await client
          .from('hosting_accounts')
          .update({
            channel,
            hosting_enabled: hostingEnabled,
            group_id: channel === 'wecom-stride' ? 'g' : null,
          })
          .eq('bot_im_id', 'bot2')
          .eq('revision', current.revision)
          .select()
          .single();
        expect(result.error).toBeNull();
      };
      const callbackB = (seq: string, customer: string, chatId: string, imContactId: string) => ({
        ...message(2, seq, false, customer),
        messageId: 'stride-' + instance + seq,
        token: 'fixture',
        source: MessageSource.MOBILE_PUSH,
        chatId,
        imContactId,
      });
      const skipped = message(2, '101');
      const skipStride = callbackB('101', instance, 'SC888', 'SU666');
      await webhook.handleMessage({ ...skipStride });
      await bindB({ previousBotId: 'bot2' });
      await gateway.accept({ ...skipped });
      await webhook.handleMessage({ ...skipStride });
      await switchB('wecom-stride', true);
      const result = await client.rpc('sync_hosting_directory', {
        p_connection_id: 'stride-primary',
        p_started_at: new Date().toISOString(),
        p_groups: [{ id: 'g', name: 'Group' }],
        p_bots: [
          { id: 'stride1', group_id: 'g', corp_id: 'org1', employee_user_id: 'hr02' },
          { id: 'stride2', group_id: 'g', corp_id: 'org1', employee_user_id: 'hr03' },
          { id: 'bot2', group_id: 'g', corp_id: 'org2', employee_user_id: 'hr01' },
        ],
      });
      expect(result.error).toBeNull();
      // 只有 PeaShot 历史，查询与模拟发送分别断言。只替换外部地址查询和发送接口。
      const senders = new StrideSenders(db, new BusinessTenantResolver(db));
      const addresses = new StrideAddressService(
        { buildApiUrl: (path: string) => 'http://127.0.0.1:1' + path } as never,
        { getOrThrow: () => 'fixture' } as never,
        db,
        ownership as never,
      );
      const lookup = jest.spyOn(http, 'fetchWithTimeout');
      const response = (value: object) => new Response(JSON.stringify({ errcode: 0, ...value }));
      const sentBefore = stride.mock.calls.length;
      try {
        const send = async (api: 'enterprise' | 'group') =>
          runForTenant('henan', async () => {
            const sender = await senders.resolve('bot2');
            expect(sender?.tenantId).toBe('henan');
            const target = await addresses.target(
              sender,
              other.chatId,
              other.imContactId,
              instance,
              api,
            );
            if (target)
              await router.sendText('stride-primary', {
                imBotId: 'bot2',
                chatId: other.chatId,
                imContactId: other.imContactId,
                imRoomId: '',
                strideTarget: { ...target, revision: sender.revision },
                text,
                token: 'fixture',
                _apiType: api,
              });
          });
        lookup
          .mockResolvedValueOnce(response({}))
          .mockResolvedValueOnce(response({ wxid: 'SU666' }))
          .mockResolvedValueOnce(response({ externalUserId: 'wrong' }))
          .mockResolvedValueOnce(response({}));
        await send('enterprise');
        await send('enterprise');
        await send('group');
        expect(stride).toHaveBeenCalledTimes(sentBefore);
        lookup
          .mockResolvedValueOnce(response({ wxid: 'SU666' }))
          .mockResolvedValueOnce(response({ externalUserId: instance }))
          .mockResolvedValueOnce(response({ chatId: 'SC888' }));
        await send('enterprise');
        expect(stride).toHaveBeenLastCalledWith(
          expect.objectContaining({ imBotId: 'bot2', imContactId: 'SU666', chatId: '' }),
        );
        await send('group');
        expect(stride).toHaveBeenLastCalledWith(
          expect.objectContaining({ imBotId: 'bot2', chatId: 'SC888', imContactId: '' }),
        );
        expect(stride).toHaveBeenCalledTimes(sentBefore + 2);
      } finally {
        lookup.mockRestore();
      }
      await switchB('wecom-stride');
      // 用真实 RPC、条件更新和去重哈希重放缺外部号的首条，两个顺序均只保留首次落库的行。
      for (const archiveFirst of [true, false]) {
        const customer = randomUUID();
        const seq = archiveFirst ? '108' : '109';
        const archive = message(2, seq, false, customer);
        const native = {
          ...callbackB(seq, customer, 'native-' + seq, 'contact-' + seq),
          messageId: archive.archive.msgid,
          externalUserId: undefined,
        };
        const strideIn = () => webhook.handleMessage({ ...native });
        const officialIn = () => gateway.accept({ ...archive });
        for (const accept of archiveFirst
          ? [officialIn, strideIn, officialIn, strideIn]
          : [strideIn, officialIn, strideIn, officialIn])
          await accept();
        const saved = await client
          .from('chat_messages')
          .select('message_id,chat_id,stride_chat_id,external_user_id,upstream_msgid,archive_seq')
          .in('message_id', [native.messageId, archive.messageId]);
        expect(saved.error).toBeNull();
        expect(saved.data).toEqual([
          {
            message_id: archiveFirst ? archive.messageId : native.messageId,
            chat_id: archiveFirst ? archive.chatId : native.chatId,
            stride_chat_id: native.chatId,
            external_user_id: customer,
            upstream_msgid: native.messageId,
            archive_seq: seq,
          },
        ]);
      }
      const secondCustomer = randomUUID();
      const late = message(2, '102');
      await gateway.accept({ ...late });
      // 只有官方存档、没有配对回调的 Stride 己方文本，切回 PeaShot 也不能推断为手发。
      const strideSelf = message(2, '110', true, randomUUID());
      await gateway.accept(strideSelf);
      const s05 = callbackB('103', instance, 'SC888', 'SU666');
      const s01 = callbackB('104', secondCustomer, 'SC001', 'SU001');
      for (const row of [s05, s01, s05, s01]) await webhook.handleMessage({ ...row });
      const departure = await client.rpc('sync_hosting_directory', {
        p_connection_id: 'stride-primary',
        p_started_at: new Date().toISOString(),
        p_groups: [{ id: 'g', name: 'Group' }],
        p_bots: [
          { id: 'stride1', group_id: 'g', corp_id: 'org1', employee_user_id: 'hr02' },
          { id: 'stride2', group_id: 'g', corp_id: 'org1', employee_user_id: 'hr03' },
        ],
      });
      expect(departure.error).toBeNull();
      const revision = (await directory.read()).accounts.find((a) => a.imBotId === 'bot2').revision;
      await directory.releaseStride(admin, {
        imBotId: 'bot2',
        tenantId: 'henan',
        groupId: 'g',
        revision,
      });
      await switchB('wecom-peashot');
      await bindB({ corpId: 'org2', employeeUserId: 'hr01' });
      const callbackLate = callbackB('107', instance, 'SC888', 'SU666');
      await webhook.handleMessage(callbackLate);
      await gateway.accept({ ...late });
      const returned = message(2, '105');
      const p02 = message(2, '106', false, secondCustomer);
      for (const row of [returned, p02, returned, p02]) await gateway.accept(row);
      const switched = await client
        .from('chat_messages')
        .select('message_id,chat_id,im_contact_id,stride_chat_id,stride_im_contact_id,channel_type')
        .eq('im_bot_id', 'bot2')
        .neq('message_id', 'message2'); // SQL 迁移样本在本轮入站前已存在
      expect(switched.error).toBeNull();
      expect(switched.data).toHaveLength(10);
      const stored = (m: InboundMessage) =>
        switched.data.find((row) => row.message_id === m.messageId);
      expect(stored(strideSelf)).toMatchObject({
        channel_type: 'wecom-peashot',
        stride_chat_id: null,
        chat_id: strideSelf.chatId,
      });
      const senderResult = await client.rpc('dashboard_peashot_reply_senders', {
        p_tenant_id: 'henan',
        p_chat_id: strideSelf.chatId,
        p_message_ids: [strideSelf.messageId],
      });
      expect(senderResult.error).toBeNull();
      expect(senderResult.data).toEqual({});
      expect(stored(other)).toMatchObject({ stride_chat_id: null, stride_im_contact_id: null });
      expect(stored(s05)).toMatchObject({
        chat_id: other.chatId,
        im_contact_id: other.imContactId,
        stride_chat_id: 'SC888',
        stride_im_contact_id: 'SU666',
        channel_type: 'wecom-stride',
      });
      expect(stored(s01)).toMatchObject({
        chat_id: 'SC001',
        im_contact_id: 'SU001',
        stride_chat_id: 'SC001',
        stride_im_contact_id: 'SU001',
      });
      expect(stored(p02)).toMatchObject({
        chat_id: 'SC001',
        im_contact_id: 'SU001',
        stride_chat_id: null,
        stride_im_contact_id: null,
        channel_type: 'wecom-peashot',
      });
      expect(stored(returned)).toMatchObject({
        chat_id: other.chatId,
        im_contact_id: other.imContactId,
        stride_chat_id: null,
        stride_im_contact_id: null,
      });
      const tail = await client.rpc('wecom_archive_tail', {
        p_tenant: 'henan',
        p_connection: 'archive2',
        p_bot: 'bot2',
        p_chat: returned.chatId,
      });
      expect(tail.error).toBeNull();
      expect(tail.data.map((m) => m.message_id)).toEqual([
        other.messageId,
        returned.messageId,
        late.messageId,
        skipped.messageId,
      ]);
      expect(returned.acceptedScope.queueKey).toBe(other.acceptedScope.queueKey);
      expect(await runForTenant('henan', () => store.getHash(factsKey(returned)))).toEqual(facts);
      expect(await redis.pttl(keyBefore)).toBeGreaterThan(0);
      expect(await redis.pttl(keyBefore)).toBeLessThan(60000);
      expect(await redis.llen(cache(returned))).toBe(6);
      expect(add).toHaveBeenCalledTimes(switchCount);
      // 模拟对账完成，重新建立执行授权后只允许处理新输入。
      const settled = await client
        .from('agent_action_records')
        .update({ status: 'succeeded' })
        .eq('action_id', instance)
        .not('wecom_receipt_id', 'is', null);
      expect(settled.error).toBeNull();
      await expect(chatDetail()).resolves.toMatchObject({
        data: {
          messages: expect.arrayContaining([
            expect.objectContaining({ content: text, source: 'UNKNOWN', replySender: 'ai' }),
          ]),
        },
      });
      await directory.executionHeartbeat(
        actor,
        'bot1',
        final.accounts.find((a) => a.imBotId === 'bot1').revision,
        true,
      );
      // 分别验证轮询和回调唤醒，在真实网关与 Redis 之间注入一次检查点失败。
      for (const notify of [false, true]) {
        const contactId = randomUUID();
        const corp = d.corps.find((c) => c.corpId === 'org1');
        const rows = [1, 2, 3].map((n) => ({
          seq: String(n),
          msgid: contactId + n,
          action: 'send',
          msgtime: Date.now() + n,
          from: contactId,
          tolist: ['hr01'],
          roomid: '',
          msgtype: 'text',
          text: { content: 'test-' + n },
        }));
        const detail = {
          external_contact: {
            external_userid: contactId,
            type: 1,
            name: 'fixture',
            avatar: 'https://example.invalid/avatar',
          },
          follow_user: [{ userid: 'hr01' }],
        };
        const first = officialMessage(rows[0], identify(corp, d.accounts, rows[0]), detail, true);
        await redis.rpush(cache(first), 'warm');
        const scope = 'poll' + String(notify);
        let failWrite = true,
          live = false,
          active = 0,
          peak = 0;
        const syncCursor = new ArchiveCursor({
          eval: (script: string, keys: string[], args: string[]) => {
            if (failWrite && args.length === 8 && args[3] === '3' && args[4] === '0') {
              failWrite = false;
              throw new Error('checkpoint_unavailable');
            }
            return redis.eval(script, keys.length, ...keys.map((k) => scope + k), ...args);
          },
        } as never);
        const page = jest.fn(async (_c: unknown, seq: string) => {
          peak = Math.max(peak, ++active);
          await new Promise((resolve) => setImmediate(resolve));
          active--;
          return {
            rows: rows.slice(Number(seq), live ? 3 : 1),
            revision: 'r',
            excludedEmployees: [],
          };
        });
        const read = async () => {
          const current = await directory.read();
          return { ...current, corps: current.corps.filter((c) => c.corpId === corp.corpId) };
        };
        const grants = jest.fn(
          async (qs: { chatId: string }[]) => new Map(qs.map((q) => [q.chatId, 1])),
        );
        const profile = jest.fn(async () => ({ detail }));
        const sync = new ArchiveSync(
          { get: () => 'true' } as never,
          { read, archiveAnchor: async () => null } as never,
          syncCursor,
          {
            page,
            employees: async () => new Set(['hr01']),
            verifyRevision: async () => {},
            archiveProfile: async () => (await profile()).detail,
            api: async () => ({
              archiveGrants: grants,
            }),
          } as never,
          gateway,
        );
        const wakes = jest.spyOn(sync, 'wake');
        const cycle = async () => {
          await sync.tick();
          if (notify) await Promise.all([sync.wake(corp), sync.wake(corp)]);
          await Promise.all(wakes.mock.results.map((r) => r.value));
        };
        const added = add.mock.calls.length;
        const checkpoint = scope + 'wecom:archive:seq:{org1}';
        await cycle();
        expect(await redis.get(checkpoint)).toBe('1');
        live = true;
        await cycle();
        expect(await redis.get(checkpoint)).toBe('1');
        expect(await syncCursor.fresh('org1')).toBe(false);
        await cycle();
        expect(page).toHaveBeenCalledTimes(3);
        await redis.del(scope + 'wecom:archive:retry:{org1}');
        await cycle();
        expect(await redis.get(checkpoint)).toBe('3');
        expect(await syncCursor.fresh('org1')).toBe(true);
        expect([peak, page.mock.calls.length, add.mock.calls.length - added]).toEqual([1, 5, 2]);
        expect(grants.mock.calls.map(([q]) => q.length)).toEqual([1, 1, 1]);
        expect(profile).toHaveBeenCalledTimes(3);
        const result = await client
          .from('chat_messages')
          .select(
            'archive_seq,ingress_pending,is_self,channel_type,hosting_connection_id,ingress_version',
          )
          .eq('chat_id', first.chatId);
        expect(result.error).toBeNull();
        expect(result.data.map((m) => m.archive_seq).sort()).toEqual(['1', '2', '3']);
        expect(result.data.every((m) => m.ingress_pending === false)).toBe(true);
        expect(
          result.data.every(
            (m) =>
              !m.is_self &&
              m.channel_type === 'wecom-peashot' &&
              m.hosting_connection_id === corp.archiveConnectionId,
          ),
        ).toBe(true);
        expect(
          result.data
            .filter((m) => m.ingress_version.startsWith('history/'))
            .map((m) => m.archive_seq),
        ).toEqual(['1']);
        expect(await redis.llen(cache(first))).toBe(4);
        // 同页重试时客户资料有无可变，首存的类型、历史标记与派发判断不能随之改变。
        const row = { ...rows[0], seq: '4', msgid: contactId + '4' };
        const pair = identify(corp, d.accounts, row);
        const missing = officialMessage(row, pair, NOT_EXTERNAL_CONTACT, false);
        await gateway.accept(missing);
        await gateway.accept(officialMessage(row, pair, detail, false));
        await gateway.accept(
          officialMessage(
            rows[1],
            identify(corp, d.accounts, rows[1]),
            NOT_EXTERNAL_CONTACT,
            false,
          ),
        );
        const stored = await client
          .from('chat_messages')
          .select(
            'contact_type,candidate_name,avatar,ingress_version,ingress_pending,external_user_id,chat_id',
          )
          .eq('message_id', missing.messageId)
          .single();
        expect(stored.error).toBeNull();
        expect(stored.data).toEqual({
          contact_type: 'UNKNOWN',
          candidate_name: null,
          avatar: null,
          ingress_version: expect.stringMatching(/^history\//),
          ingress_pending: false,
          external_user_id: contactId,
          chat_id: first.chatId,
        });
        expect(add.mock.calls.length - added).toBe(2);
        await sync.onModuleDestroy();
      }
      // 五个外部联系人各两条绑定前记录，外加一条组织未确认的授权外部单聊。逐条重放。
      const beforeReplay = add.mock.calls.length;
      const incomingIds: string[] = [];
      for (let n = 0; n < 10; n++) {
        const historical = message(
          1,
          String(210 + n),
          n % 2 === 1,
          instance + 'history' + Math.floor(n / 2),
        );
        historical.timestamp = String(Date.now() - 86400000);
        historical.archive.historyOnly = true;
        incomingIds.push(historical.messageId);
        await gateway.accept(historical);
        await gateway.accept(historical);
      }
      const archived = await client
        .from('chat_messages')
        .select('external_user_id,ingress_pending,tenant_id')
        .in('message_id', incomingIds);
      expect(archived.error).toBeNull();
      expect(archived.data).toHaveLength(10);
      expect(new Set(archived.data.map((r) => r.external_user_id)).size).toBe(5);
      expect(archived.data.every((r) => r.tenant_id === 'henan' && !r.ingress_pending)).toBe(true);
      const employee = 'unassigned',
        outsider = randomUUID();
      const corp = d.corps.find((c) => c.corpId === 'org1');
      const unknown = {
        from: outsider,
        tolist: [employee],
        action: 'send',
        msgtype: 'new_kind',
        msgid: randomUUID(),
        seq: '231',
        roomid: '',
        msgtime: Date.now(),
      };
      const pair = classify(corp, d.accounts, unknown, new Set(), new Set([employee]));
      if (typeof pair === 'string') throw Error('external_pair_expected');
      const pending = officialMessage(
        unknown,
        pair,
        {
          external_contact: {
            external_userid: outsider,
            name: 'fixture',
            type: 2,
            avatar: 'https://example.invalid/avatar',
          },
          follow_user: [{ userid: employee }],
        },
        false,
      );
      await gateway.accept(pending);
      await gateway.accept(pending);
      const isolated = await client
        .from('chat_messages')
        .select('tenant_id,history_only_reason,ingress_pending,upstream_msgid,payload')
        .eq('message_id', pending.messageId);
      expect(isolated.error).toBeNull();
      expect(isolated.data).toEqual([
        expect.objectContaining({
          tenant_id: null,
          history_only_reason: 'wecom_identity_pending',
          ingress_pending: false,
          upstream_msgid: unknown.msgid,
          payload: expect.objectContaining({
            archiveCorpId: corp.corpId,
            archiveWecomUserId: employee,
            kind: 'new_kind',
          }),
        }),
      ]);
      expect(add).toHaveBeenCalledTimes(beforeReplay);
    } finally {
      redis.disconnect();
    }
  },
  30000,
);
