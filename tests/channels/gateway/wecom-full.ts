import { ChatSessionService } from '@biz/message/services/chat-session.service';
import { ChatMessageRepository } from '@biz/message/repositories/chat-message.repository';
import { getQueueToken } from '@nestjs/bull';
import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import { ActionRecoveryService } from '@biz/action-execution/action-recovery.service';
import { ReplyRecoveryService } from '@channels/gateway/delivery/reply-recovery.service';
import { ChannelGatewayService } from '@channels/gateway/ingress/channel-gateway.service';
import { officialMessage } from '@channels/adapters/wecom-peashot/archive-message';
import { ContextService } from '@/agent/generator/context/context.service';
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ResponseInterceptor } from '@infra/server/response/interceptors/response.interceptor';
import { HttpExceptionFilter } from '@infra/server/response/filters/http-exception.filter';
import { createGlobalValidationPipe } from '@infra/server/validation/global-validation-pipe';
import { Logger, UnauthorizedException } from '@nestjs/common';
import { createServer } from 'node:http';
import { AddressInfo, Socket } from 'node:net';
import { once } from 'node:events';
import { fork, ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import Redis from 'ioredis';
import { drawFace } from './desktop.fixture';

import { RedisService } from '@infra/redis/redis.service';
import { ApiTokenGuard } from '@infra/server/guards/api-token.guard';
import { DashboardAccountsService } from '@infra/server/dashboard-access/dashboard-accounts.service';
import { ArchiveSync } from '@channels/adapters/wecom-peashot/archive-sync.service';
import {
  ArchiveSource,
  archivePage,
  type ArchiveRow,
} from '@channels/adapters/wecom-peashot/archive-source';
import { DesktopController } from '@channels/adapters/wecom-peashot/desktop.controller';
import { WecomDirectoryController } from '@channels/gateway/routing/wecom-directory.controller';
import { MessageIngressController } from '@channels/adapters/wecom-stride/ingress/message-ingress.controller';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { HostingBindingsService } from '@biz/center-dashboard/hosting-bindings.service';
import { SimpleMergeService } from '@channels/gateway/runtime/simple-merge.service';
import { MessageProcessor } from '@channels/gateway/runtime/message.processor';
import { MessageRuntimeConfigService } from '@channels/gateway/runtime/message-runtime-config.service';
import { DurableReplyDeliveryService } from '@channels/gateway/delivery/durable-reply-delivery.service';
import { LlmExecutorService } from '@/llm/llm-executor.service';
import { AgentRunnerService } from '@/agent/runner/agent-runner.service';
import { OutputGuardrailService } from '@/agent/guardrail/output/output-guardrail.service';
import { identify } from '@channels/adapters/wecom-peashot/archive-message';
import { buildChatHistoryCacheKey } from '@/memory/short-term/chat-history-cache.util';
import { MessageWindowService } from '@/memory/short-term/message-window.service';
import { runForTenant } from '@infra/supabase/business-tenant';

const mode = process.argv[2],
  fault = ['cache', 'pending', 'mid', 'before', 'after'].includes(mode),
  env = process.env,
  box = env.TEST_WECOM_TLS_DIR;
const ip = '127.0.0.1',
  dbUrl = 'http://' + ip + ':' + env.TEST_WECOM_POSTGREST_PORT;
// 根模块会启动定时任务。限制本进程的全部 TCP 出站，包括不经 fetch 的客户端。
const dial = Socket.prototype.connect;
Socket.prototype.connect = function (...args: unknown[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'number' ? args[1] : first?.host;
  if (host !== ip) throw new Error('external_tcp_forbidden');
  return Reflect.apply(dial, this, args);
} as typeof dial;
const corpId = 'ww_demo_hn',
  tenantId = 'henan',
  groupId = 'g_hn',
  connectionId = 'wecom-peashot-hn';
const imBotId = '81001',
  memberId = '10000000-0000-4000-8000-000000000001',
  deviceId = 'desktop-test',
  employeeUserId = 'hr01';
const scope = { corpId, tenantId, connectionId, imBotId, deviceId, employeeUserId };
const reply = '请问您想在哪个区工作';
const rows: ArchiveRow[] = [];
const shRows: ArchiveRow[] = [];
const metrics = { stride: 0, model: 0, core: 0, guard: 0, click: 0, ready: 0 };
const report = (event: string, value: unknown = '') =>
  process.stdout.write(JSON.stringify({ event, value }) + '\n');
function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error('fixture_' + code);
}
async function until(check: () => Promise<boolean> | boolean, code: string, limit = 12000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(80);
  }
  throw new Error('fixture_' + code);
}
const errors = new Set<string>();
function warn(message: unknown, ...args: unknown[]) {
  const key = String(args.at(-1) ?? 'unknown')
    .replace(/[^a-zA-Z]/g, '')
    .slice(0, 48);
  const code =
    typeof message === 'object'
      ? JSON.stringify(message)
          .match(/"(?:event|phase)":"[a-z_]+"/g)
          ?.join(' ')
      : String(message)
          .match(/[a-zA-Z_]{5,}/g)
          ?.filter((w) => w.includes('_') && !w.startsWith('wc_') && !w.startsWith('wa_'))
          .slice(-2)
          .join(' ');
  errors.add(key + ' ' + (code ?? ''));
}
const httpFetch = global.fetch;
global.fetch = async (input, options) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  if (u.hostname !== ip) throw new Error('external_network_forbidden');
  if (u.origin === dbUrl && u.pathname.startsWith('/rest/v1/')) {
    const headers = new Headers(options?.headers);
    headers.delete('authorization');
    u.pathname = u.pathname.slice(8);
    input = u.toString();
    options = { ...options, headers };
  }
  const r = await httpFetch(input, { ...options, redirect: 'error' });
  if (u.origin === dbUrl && !r.ok) {
    const err = await r
      .clone()
      .json()
      .catch(() => ({}));
    errors.add(
      u.pathname +
        ' ' +
        err.code +
        ' ' +
        (err.code === 'P0001' ? err.message?.match(/[a-z_]{3,}/g)?.slice(0, 5) : '') +
        ' ' +
        (err.message?.match(/(?:column|function|relation|table) [a-zA-Z0-9._'"]+/)?.[0] ?? ''),
    );
  }
  return r;
};
const client = createClient(dbUrl, 'fixture', {
  auth: { persistSession: false, autoRefreshToken: false },
  global: {
    fetch: async (input, options) => {
      const headers = new Headers(options?.headers);
      headers.delete('authorization');
      return fetch(String(input).replace('/rest/v1/', '/'), { ...options, headers });
    },
  },
});
// 仅声明本脚本核对的脱敏字段投影，测试日志不输出完整行。
type FixtureRow = {
  chat_id: string;
  im_bot_id: string;
  stride_chat_id: string;
  message_id: string;
  role: string;
  content: string;
  timestamp: string;
  is_self: boolean;
  channel_type: string;
  upstream_msgid: string;
  tenant_id: string;
  status: string;
  delivery_result?: { accepted: number };
  recovery?: { replySegments?: string[] };
  review_reason?: string;
  projection_status?: string;
  wecom_route: { legacy?: boolean; channel: string };
  wecom_permit?: { permit: string; session: string };
  logical_turn_id: string;
  action_id: string;
  wecom_desktop_evidence?: { outcome: string };
  completion?: { evidence?: { kind: string } };
  request_id: string;
  dispatch_attempt_id: string;
  intent: { parameters: { text: string } };
};
async function records(table: string, fields = '*') {
  const { data, error } = await client.from(table).select(fields);
  ensure(!error, 'query_' + table);
  return data as unknown as FixtureRow[];
}
async function counts() {
  const data = await Promise.all(
    [
      'chat_messages',
      'agent_reply_inputs',
      'agent_reply_turns',
      'agent_action_records',
      'agent_action_evidence',
    ].map((table) => records(table)),
  );
  return {
    totals: data.map((d) => d.length),
    turn: data[2].map((t) => [
      t.status,
      t.delivery_result?.accepted,
      t.recovery?.replySegments?.length,
      t.review_reason,
      t.projection_status,
    ]),
    actions: data[3].map((a) => [a.status, !!a.wecom_permit, a.wecom_desktop_evidence?.outcome]),
    evidence: data[4].map((e) => e.completion?.evidence?.kind),
    ...metrics,
  };
}
async function verifyCounts(expected: number[], code: string) {
  const state = await counts();
  ensure(state.totals.join(',') === expected.join(','), code);
  return state;
}
const desktop = new Set<ChildProcess>();
const stopAll = () => {
  for (const p of desktop) if (p.exitCode === null && p.signalCode === null) p.kill();
};
process.on('exit', stopAll);
const redis = new Redis(Number(env.TEST_WECOM_REDIS_PORT), ip);

const actors = {
  admin: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  owner: '20000000-0000-4000-8000-000000000001',
  other: '20000000-0000-4000-8000-000000000002',
};
const source = {
  verifyConfiguration: async () => {},
  employees: async () => new Set([employeeUserId]),
  verifyRevision: async () => {},
  page: async (c: { corpId: string }, seq: string) => ({
    revision: 'fixture',
    excludedEmployees: [],
    rows: archivePage.parse(
      (c.corpId === corpId ? rows : c.corpId === 'ww_demo_sh' ? shRows : []).filter(
        (r) => BigInt(r.seq) > BigInt(seq),
      ),
    ),
  }),
  archiveProfile: async (_c: unknown, q: { externalUserId: string; employeeUserId: string }) =>
    (await (await source.api(_c, q)).customer()).detail,
  api: async (_c: unknown, q: { externalUserId: string; employeeUserId: string }) => ({
    archiveGrants: async (qs: { chatId: string }[]) => new Map(qs.map((q) => [q.chatId, 1])),
    profile: async () => (await source.api(_c, q)).customer(),
    archiveConsentTime: async () => 1,
    customer: async () => ({
      avatarUrl: 'https://example.invalid/avatar',
      avatarBytes: drawFace().toBuffer('image/png'),
      detail: {
        external_contact: {
          name: '小麦',
          type: 1,
          external_userid: q.externalUserId,
          avatar: 'https://example.invalid/avatar',
        },
        follow_user: [{ userid: q.employeeUserId }],
      },
    }),
  }),
};
function add(n: number, self = false, external = 'ext_demo', content = '样例咨询' + n) {
  const row = {
    seq: String(9007199254740992n + BigInt(n)),
    msgid: 'demo' + n,
    action: 'send',
    from: self ? employeeUserId : external,
    tolist: [self ? external : employeeUserId],
    roomid: '',
    msgtime: Date.now(),
    msgtype: 'text',
    text: { content },
  };
  rows.push(row);
  return row;
}
const encode = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(encode) : typeof v === 'string' ? Buffer.from(v).toString('base64') : v;
async function main() {
  ensure(env.NODE_ENV === 'test' && box && box.includes('/cake-bridge.'), 'isolation');
  const strideRequests = new Map<string, string>();
  Logger.overrideLogger({ log() {}, debug() {}, verbose() {}, warn, error: warn });
  const bridge = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    res.setHeader('content-type', 'application/json');
    const send = (value: unknown) => res.end(JSON.stringify(value));
    try {
      if (path === '/' || path === '/pipeline' || path === '/multi-exec') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const input = JSON.parse(body);
        const run = async ([cmd, ...params]: string[]) => {
          const data =
            cmd.toUpperCase() === 'HGETALL'
              ? Object.entries(await redis.hgetall(params[0])).flat()
              : await redis.call(cmd, ...params);
          return { result: req.headers['upstash-encoding'] === 'base64' ? encode(data) : data };
        };
        if (path === '/') send(await run(input));
        else {
          const outputs = [];
          for (const item of input) outputs.push(await run(item));
          send(outputs);
        }
      } else if (path.endsWith('/group/list')) {
        send({ errcode: 0, data: [{ id: groupId, name: '测试组' }] });
      } else if (path.endsWith('getGroupBots')) {
        send({
          errcode: 0,
          groups: [
            {
              id: groupId,
              token: 'fixture',
              bots: [1, 2, 3, 4, 5].map((i) => ({
                wxid: '8100' + i,
                corpId,
                wecomUserId: 'hr0' + i,
                id: 'bot' + i,
              })),
            },
          ],
        });
      } else {
        report('external-path', path.replace(/[^a-zA-Z/]/g, ''));
        if (/send/i.test(path)) {
          metrics.stride++;
          if (mode === 'stride-restart') {
            let body = '';
            for await (const chunk of req) body += chunk;
            const sent = JSON.parse(body);
            if (
              path === '/stream-api/message/send' &&
              sent.token === 'fixture' &&
              sent.chatId === 'stride-chat-81004'
            )
              strideRequests.set(sent.chatId, sent.externalRequestId);
            if (
              path === '/api/v2/message/send' &&
              sent.imBotId === '81003' &&
              sent.imContactId === 'stride-contact'
            )
              strideRequests.set('stride-chat-81003', sent.externalRequestId);
          }
        }
        send({
          errcode: 0,
          errmsg: 'ok',
          data: { messageId: 'synthetic-receipt' },
          messageId: 'synthetic-receipt',
          success: true,
        });
      }
    } catch {
      errors.add('bridge' + path);
      res.writeHead(500);
      res.end();
    }
  });
  bridge.listen(0, ip);
  await once(bridge, 'listening');
  const url = 'http://' + ip + ':' + (bridge.address() as AddressInfo).port;
  Object.assign(env, {
    PORT: '8585',
    STRIDE_API_BASE_URL: url,
    STRIDE_ENTERPRISE_API_BASE_URL: url,
    STRIDE_ENTERPRISE_TOKEN: 'fixture',
    AGENT_CHAT_MODEL: 'qwen/qwen4-max',
    UPSTASH_REDIS_REST_URL: url,
    UPSTASH_REDIS_REST_TOKEN: 'fixture',
    DULIDAY_API_TOKEN: 'fixture',
    DASHSCOPE_API_KEY: 'fixture',
    DEEPSEEK_API_KEY: 'fixture',
    NEXT_PUBLIC_SUPABASE_URL: dbUrl,
    SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    FEISHU_ALERT_WEBHOOK_URL: url + '/hook',
    FEISHU_ALERT_SECRET: 'fixture',
    REDIS_HOST: ip,
    REDIS_PORT: env.TEST_WECOM_REDIS_PORT,
    ACTION_EXECUTION_MODE: 'execute',
    ACTION_EXECUTION_CUTOVER_AT: '2025-01-01T00:00:00Z',
    WECOM_DESKTOP_ENABLED: mode === 'stride-http' ? 'false' : 'true',
    WECOM_DESKTOP_EXECUTE: 'true',
    WECOM_DESKTOP_HOST: ip,
    WECOM_DESKTOP_PORT: env.TEST_WECOM_TLS_PORT,
    WECOM_DESKTOP_CERT: box + '/test.crt',
    WECOM_DESKTOP_KEY: box + '/test.key',
    WECOM_ARCHIVE_ENABLED: 'true',
  });
  const { AppModule } = await import('@/app.module');
  const root = await Test.createTestingModule({ imports: [AppModule] })

    .overrideProvider(ArchiveSource)
    .useValue(source)
    .overrideProvider(DashboardAccountsService)
    .useValue({
      identify: async (token: string) => {
        const { data: a } = await client
          .from('tenant_members')
          .select('*')
          .eq('user_id', actors[token])
          .maybeSingle();
        if (!a || a.disabled) throw new UnauthorizedException();
        return {
          memberId: a.id,
          userId: a.user_id,
          tenant: { readsAllTenants: a.organization === 'headquarters' },
          loginName: a.login_name,
          organization: a.organization,
          hostingGroupId: a.hosting_group_id,
          disabled: a.disabled,
        };
      },
    })
    .overrideProvider(TypesafeClientService)
    .useValue({
      isConfigured: () => true,
      systemOne: async ({ model, questions }) => ({
        model,
        nouls: Object.fromEntries(Object.keys(questions).map((key) => [key, 0])),
      }),
    })
    .overrideProvider(LlmExecutorService)
    .useValue({
      supportsVisionInput: async () => false,
      generate: async () => {
        metrics.model++;
        return {
          text: reply,
          steps: [{ text: reply, toolCalls: [], toolResults: [], finishReason: 'stop' }],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        };
      },
    })
    .compile();
  const hook = (service: object, name: string, metric: keyof typeof metrics) => {
    const original = service[name].bind(service);
    service[name] = (...args: unknown[]) => {
      metrics[metric]++;
      const value = original(...args);
      if (value instanceof Promise)
        value.catch((err) =>
          report('traced-error', [
            name,
            err.name,
            err.message?.match(/[a-zA-Z_]{4,}/g)?.slice(0, 6),
            err.stack
              ?.split('\n')
              .slice(1, 6)
              .map((line: string) => line.match(/[\w.-]+\.ts:\d+/)?.[0]),
          ]),
        );
      return value;
    };
  };
  hook(root.get(AgentRunnerService), 'runInboundTurn', 'core');
  hook(root.get(OutputGuardrailService), 'check', 'guard');
  // 正常和断线场景交给 Nest 根模块注册守卫、启动 Bull、WSS、归档和恢复器。
  // 只有故障注入和独立页面场景才分开启动，避免消费者抢走待检查的任务。
  const lifecycle = ['e2e', 'interrupt', 'ambiguous'].includes(mode);
  const isolatedControllers = async () => {
    const controllers = [WecomDirectoryController, DesktopController, MessageIngressController];
    const deps = new Set(controllers.flatMap((c) => Reflect.getMetadata('design:paramtypes', c)));
    return Test.createTestingModule({
      controllers,
      providers: Array.from(deps, (provide) => ({ provide, useValue: root.get(provide) })),
    }).compile();
  };
  const mod = lifecycle ? root : await isolatedControllers();
  const app = mod.createNestApplication({ logger: false });
  const duringRestart = Date.now() - 1000;
  if (mode === 'stride-restart' || mode === 'stride-http') {
    await root.get(HostingBindingsService).prepareStride();
    const ready = (await root.get(WecomDirectoryService).read()).accounts;
    ensure(ready.filter((a) => a.strideVerified && a.hostingEnabled).length === 4, 'stride_boot');
  }
  app.useGlobalInterceptors(new ResponseInterceptor(root.get(Reflector)));
  app.useGlobalPipes(createGlobalValidationPipe());
  app.useGlobalFilters(root.get(HttpExceptionFilter));
  if (!lifecycle) {
    app.useGlobalGuards(root.get(ApiTokenGuard));
    await root.get(ContextService).onModuleInit();
    await root.get(RedisService).onModuleInit();
    await root.get(MessageRuntimeConfigService).onModuleInit();
    root.get(DurableReplyDeliveryService).onModuleInit();
  }
  if (mode === 'reader') {
    const point = process.argv[3];
    const pending = once(process, 'message');
    process.send({ kind: 'awaiting' });
    const data = await pending;
    rows.push(...archivePage.parse(data[0]));
    const worker = root.get(ArchiveSync);
    const c = (await root.get(WecomDirectoryService).read()).corps[0];
    if (point === 'pending') {
      const queue = root.get(getQueueToken('message-merge'));
      queue.add = () => process.kill(process.pid, 'SIGKILL');
    }
    const service =
      point === 'cache'
        ? root.get(ChatMessageRepository)
        : point === 'before'
          ? root.get(ChatSessionService)
          : root.get(ChannelGatewayService);
    const method = point === 'before' || point === 'cache' ? 'receive' : 'accept';
    const run = service[method].bind(service);
    let processed = 0;
    service[method] = async (...args: unknown[]) => {
      const value = await run(...args);
      if (++processed === (point === 'after' ? 2 : 1) && point !== 'resume' && point !== 'pending')
        process.kill(process.pid, 'SIGKILL');
      return value;
    };
    // 保存与分派在生产中并行。仅这三个故障点指定先写库，再允许入队，
    // 否则 Redis 可能先返回，导致强杀落在另一个边界。恢复进程不插桩。
    if (['cache', 'before', 'pending'].includes(point)) {
      const history = root.get(ChatSessionService);
      const receive = history.receive.bind(history);
      let writing: ReturnType<ChatSessionService['receive']>;
      history.receive = (...args) => (writing = receive(...args));
      const merge = root.get(SimpleMergeService);
      const add = merge.addMessage.bind(merge);
      merge.addMessage = async (message) => {
        ensure(writing, 'history_not_started');
        await writing;
        return add(message);
      };
    }
    await worker.wake(c);
    ensure(point === 'resume', 'missed_fault');
    process.exit(0);
  }
  if (!lifecycle && !fault && !['stride-http', 'stride-restart'].includes(mode))
    await root.get(MessageProcessor).onModuleInit();
  await app.listen(0, ip);
  report('nest', { rootLifecycle: lifecycle });
  Logger.overrideLogger({ log() {}, debug() {}, verbose() {}, warn, error: warn });
  const base = await app.getUrl();
  const request = async (path: string, body?: unknown, user = 'admin', reject = false) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: 'Bearer ' + user, 'content-type': 'application/json' },
    });
    const result = await res.json();
    if (!res.ok && !reject)
      report('http-error', [
        path,
        res.status,
        String(result.message)
          .match(/[\u4e00-\u9fa5]+/g)
          ?.slice(0, 3),
      ]);
    ensure(reject ? !res.ok : res.ok, 'HTTP_' + res.status + path);
    if (res.ok && path !== '/message') {
      ensure(result.success === true && result.data, 'response_envelope');
      if (path.endsWith('/ticket'))
        ensure(res.headers.get('cache-control') === 'no-store', 'ticket_cache');
      return result.data;
    }
    return result;
  };
  if (mode === 'stride-http') {
    process.send({ url: base });
    await once(process, 'disconnect');
    return;
  }
  const config = '/config/wecom',
    prefix = '/channels/wecom-peashot/';
  const directory = root.get(WecomDirectoryService);
  const sync = root.get(ArchiveSync);
  await request(config, undefined, 'other', true);
  const groupSwitch = async (p_blacklisted: boolean) => {
    const { error } = await client.rpc('set_hosting_group_blacklisted', {
      p_group_id: groupId,
      p_blacklisted,
    });
    ensure(!error, 'group_switch');
  };
  const d = await directory.read();
  ensure(d.accounts.length === 5, 'directory_sync');
  report(
    'directory',
    d.accounts.map((a) => [a.revision, a.hostingEnabled, a.archiveVerified, a.strideVerified]),
  );
  const callbackFor = (n: number, bot = '81002', self = false) => ({
    orgId: corpId,
    imBotId: bot,
    botId: 'bot' + bot.at(-1),
    botUserId: 'hr0' + bot.at(-1),
    chatId: 'stride-chat-' + bot,
    groupId,
    token: 'fixture',
    imContactId: 'stride-contact',
    externalUserId: 'ext_demo',
    contactName: '样例',
    messageType: 7,
    contactType: 1,
    messageId: 'stride-' + bot + '-' + n,
    timestamp: Date.now(),
    isSelf: self,
    source: 0,
    payload: { text: self ? reply : '虚构咨询' + n },
  });
  if (mode === 'stride-restart') {
    // 发布者与消费者单独启动。保留同一临时 PostgreSQL 和 Redis，先确认 HTTP 应答，再终止发布进程。
    const child = fork(__filename, ['stride-http'], { env: { ...env }, silent: true });
    desktop.add(child);
    const [{ url: publisher }] = await once(child, 'message', {
      signal: AbortSignal.timeout(20000),
    });
    // 旧会话有唯一完整记录，新会话只能使用已核实的回调地址。模拟客户资料尚未生成。
    const group = callbackFor(1, '81004');
    const callbacks = [
      { ...callbackFor(1, '81003'), timestamp: duringRestart, externalUserId: undefined },
      {
        data: {
          botWxid: group.imBotId,
          botId: group.botId,
          botWeixin: group.botUserId,
          contactId: group.imContactId,
          contactType: group.contactType,
          chatId: group.chatId,
          type: group.messageType,
          messageId: group.messageId,
          payload: group.payload,
          token: group.token,
          timestamp: duringRestart,
          source: group.source,
          isSelf: false,
        },
      },
    ];
    for (const event of callbacks) {
      const response = await fetch(publisher + '/message', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(event),
      });
      ensure(response.ok, 'callback_ack');
      await response.text();
    }
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    const [, killed] = await exited;
    desktop.delete(child);
    ensure(killed === 'SIGKILL', 'publisher_exit');
    report('ack-before-kill', await verifyCounts([4, 0, 0, 0, 0], 'before_worker'));
    for (const event of callbacks) await request('/message', event);
    await root.get(MessageProcessor).onModuleInit();
    await until(
      async () =>
        metrics.stride === 2 &&
        (await records('agent_reply_turns')).every((t) => t.status === 'acked'),
      'consumer_restart',
      18000,
    );
    for (const event of callbacks) await request('/message', event);
    await sleep(1500);
    const summary = await verifyCounts([4, 2, 2, 2, 2], 'after_worker');
    const actions = await records('agent_action_records');
    ensure(
      strideRequests.size === 2 &&
        actions.every(
          (a) =>
            a.wecom_route.channel === 'wecom-stride' &&
            strideRequests.get(a.chat_id) === a.request_id,
        ) &&
        metrics.stride === 2 &&
        metrics.click === 0,
      'account_dispatch',
    );
    report('stride-restart', summary);
    // 从已受理的真实请求反查 ID，通过原始 HTTP 回调补证。伪造的嵌套字段不能取代原 ID。
    const migrated = actions.find((a) => a.chat_id === 'stride-chat-81003');
    const receipt = {
      ...callbackFor(2, '81003', true),
      source: 6,
      externalRequestId: migrated.request_id,
      _apiType: 'group',
      payload: { text: migrated.intent.parameters.text, externalRequestId: 'cake_other' },
    };
    await request('/message', receipt);
    await request('/message', receipt);
    const evidence = await verifyCounts([5, 2, 2, 2, 3], 'stride-exact-callback');
    ensure(
      evidence.evidence.filter((k) => k === 'completed').length === 1 &&
        metrics.stride === 2 &&
        metrics.click === 0,
      'stride-exact-once',
    );
    report('stride-exact-callback', evidence);
    await app.close();
    await root.close();
    return;
  }
  if (mode === 'pc') {
    const ui = fork(resolve(__dirname, 'wecom-pc.mjs'), [base], {
      execArgv: [],
      env: { ...env, NODE_PATH: env.TEST_PLAYWRIGHT_DIR },
    });
    const [status] = await once(ui, 'exit');
    ensure(status === 0, 'pc');
    await app.close();
    await root.close();
    return;
  }
  // 两个并发绑定只允许一个完成，无须预建企业或小组。
  const otherMember = '10000000-0000-4000-8000-000000000002';
  const bind = (id: string, corpId: string, employeeUserId: string) =>
    client.rpc('save_hosting_bindings', {
      p_member_id: id,
      p_tenant: 'headquarters',
      p_actor: actors.admin,
      p_connection_id: 'stride-primary',
      p_peashot: { corpId, employeeUserId },
    });
  const results = await Promise.all(
    ['hr04', 'hr05'].map((id) => bind(otherMember, 'standalone', id)),
  );
  ensure(results.filter((r) => !r.error).length === 1, 'member_conflict');
  // 绑定事务独立于后台同步。若共享了提交前发出的在途读取，下一次必须立即读到新绑定。
  const boundBot = async () =>
    (await directory.read()).accounts.find(
      (a) => a.channel === 'wecom-peashot' && a.memberId === otherMember,
    )?.imBotId;
  const winner = (await boundBot()) ?? (await boundBot());
  ensure(winner, 'member_binding_visible');
  const corp = d.corps[0];
  const shanghai = 'ww_demo_sh';
  if (mode === 'e2e') {
    const extra = '10000000-0000-4000-8000-000000000003';
    ensure(
      !(await client.from('tenant_members').update({ disabled: false }).eq('id', extra)).error,
      'activate_third',
    );
    ensure(!(await bind(extra, shanghai, employeeUserId)).error, 'other_corp_binding');
    ensure(
      !(
        await client.from('system_config').insert({
          key: 'wecom_corp:' + shanghai,
          value: {
            name: '上海测试',
            archiveConnectionId: 'wecom-peashot-sh',
            credentialRef: 'test-sh',
            revision: 1,
          },
        })
      ).error,
      'other_corp_credentials',
    );
  }
  await sleep(30);
  add(1);
  add(2, true);
  add(3);
  const chatId = identify(corp, d.accounts, rows[0]).query.chatId;
  const key = runForTenant(tenantId, () => buildChatHistoryCacheKey(chatId));
  const memory = root.get(RedisService);
  const warm = async (chat: string) => {
    // 从业务读取入口回填缓存，杜绝夹具自行拼装窗口掩盖租户、字段或缓存键错误。
    const window = await runForTenant(tenantId, () =>
      root.get(MessageWindowService).readMessages(chat),
    );
    const cached = runForTenant(tenantId, () => buildChatHistoryCacheKey(chat));
    ensure(window.length === 3 && (await memory.llen(cached)) === 3, 'initial_window');
  };
  const waitPage = async (last: ArchiveRow) => {
    if (!lifecycle) await sync.wake(corp);
    await until(
      async () => (await redis.get('test:wecom:archive:seq:{' + corpId + '}')) === last.seq,
      'page_committed',
    );
  };
  await waitPage(rows[2]);
  await warm(chatId);
  report('bootstrap', [await counts(), await memory.llen(key)]);
  ensure((await records('chat_messages')).length === 3, 'history');
  if (!fault && !lifecycle) sync.onApplicationBootstrap();
  const launch = async (version: 3 | 4, interrupt = false, stale?: unknown) => {
    const cwd = resolve('../peashot-agent');
    const child = fork('tests/managed-process.mjs', [], {
      cwd,
      execArgv: [],
      env: { NODE_EXTRA_CA_CERTS: box + '/test.crt', PATH: env.PATH },
      silent: true,
    });
    desktop.add(child);
    let ready = false,
      observed = false,
      requests = 0;
    child.on('exit', () => desktop.delete(child));
    child.on('message', async (m: Record<string, unknown>) => {
      if (m.kind === 'ticket') {
        requests++;
        if (stale) {
          if (requests === 1) child.send({ kind: 'ticket', value: stale });
          return;
        }
        const value = await request(
          prefix + 'ticket',
          { version, deviceId, imBotId },
          'owner',
        ).catch(() => null);
        if (child.connected) child.send({ kind: 'ticket', value });
      }
      if (m.kind === 'ready') {
        metrics.ready++;
        ready = true;
      }
      if (m.kind === 'observed') observed = true;
      if (m.kind === 'click') metrics.click++;
    });
    const observe = async () => {
      observed = false;
      child.send({
        kind: 'desktop',
        interrupt,
        messages: rows
          .filter((r) => r.from === 'ext_demo' || r.tolist.includes('ext_demo'))
          .slice(-5)
          .map((r) => ({ isSelf: r.from === employeeUserId, text: r.text.content })),
      });
      await until(() => observed, 'desktop');
    };
    await observe();
    child.send({
      kind: 'login',
      account: { corpId: 'ww_demo_hn', employeeUserId: 'hr01', imBotId: '81001' },
    });
    child.send({
      kind: 'start',
      version,
      scope,
      url: 'wss://' + ip + ':' + env.TEST_WECOM_TLS_PORT + prefix + 'desktop',
    });
    await until(() => (stale ? requests >= 2 : ready), 'connection', 7000);
    if (stale) ensure(!ready, 'stale_login');
    await sleep(120);
    return {
      child,
      observe,
      stop: async () => {
        if (!child.connected) return;
        child.send({ kind: 'stop' });
        await once(child, 'exit');
      },
    };
  };
  const replay = async (row: ArchiveRow) => {
    const pair = identify(corp, d.accounts, row);
    const { detail } = await (await source.api(corp, pair.query)).customer();
    await root.get(ChannelGatewayService).accept(officialMessage(row, pair, detail, false));
  };
  const off = add(4);
  await waitPage(off);
  await replay(off);
  ensure((await memory.llen(key)) === 4, 'cache-archive-off');
  report('archive-off', [await verifyCounts([4, 0, 0, 0, 0], 'archive-off'), 4]);
  const ticket = { version: 4, deviceId, imBotId };
  await request(prefix + 'ticket', ticket, 'owner');
  await request(prefix + 'ticket', { ...ticket, version: 3 }, 'other', true);
  const currentTicket = await request(prefix + 'ticket', { ...ticket, version: 3 }, 'owner');
  const setMember = async (fields: object) => {
    const result = await client
      .from('tenant_members')
      .update(fields)
      .eq('id', memberId)
      .select('id')
      .single();
    ensure(result.data?.id === memberId, 'member_update');
  };
  await setMember({ user_id: '30000000-0000-4000-8000-000000000009' });
  const rejected = await launch(3, false, currentTicket);
  await rejected.stop();
  await setMember({ user_id: actors.owner, disabled: true });
  await request(prefix + 'ticket', { ...ticket, version: 3 }, 'owner', true);
  await setMember({ disabled: false, hosting_group_id: null });
  const mine = async () => (await request(prefix + 'me', undefined, 'owner')).account;
  ensure((await mine())?.imBotId === imBotId, 'personal_without_group');
  ensure(
    (await request(prefix + 'me', undefined, 'other')).account?.imBotId === winner,
    'personal_isolation',
  );
  await request(prefix + 'ticket', { ...ticket, version: 3 }, 'owner');
  await setMember({ hosting_group_id: groupId });
  report('revoked-login', {
    oldTicketRejected: true,
    disabledRejected: true,
    groupIndependent: true,
  });
  const hosting = async (enabled: boolean) =>
    request(prefix + 'hosting', { imBotId, enabled, revision: (await mine()).revision }, 'owner');
  // 强杀场景不启动后台轮询。在只读核验与开启前实际读一次空页，沿用生产的 5 秒新鲜度。
  if (fault) await sync.wake(corp);
  const probe = await launch(3);
  ensure(
    (await request(prefix + 'probe', { imBotId, chatId }, 'owner')).reason === 'dry_run',
    'dry_run',
  );
  await probe.stop();
  if (fault) await sync.wake(corp);
  ensure(!(await mine()).hostingEnabled, 'probe_cannot_enable');
  await replay(off);
  const interrupted = mode === 'interrupt' || mode === 'ambiguous';
  const session = await launch(4, interrupted);
  await until(async () => (await mine()).hostingEnabled, 'execute_heartbeat');
  await sleep(30);
  add(5);
  const last = add(6);
  await session.observe();
  if (fault) {
    const runReader = async (point: string) => {
      const child = fork(__filename, ['reader', point], { env: { ...env }, silent: true });
      desktop.add(child);
      child.on('message', () => child.send(rows));
      const [code, signal] = await once(child, 'exit');
      desktop.delete(child);
      ensure(point === 'resume' ? code === 0 : signal === 'SIGKILL', 'reader_exit');
    };
    const evidence = async () => {
      const pending = await redis.keys('test:wecom:message:pending:*');
      return {
        seq: await redis.get('test:wecom:archive:seq:{' + corpId + '}'),
        cache: await memory.llen(key),
        queue: pending.length ? await redis.llen(pending[0]) : 0,
        ...(await counts()),
      };
    };
    await runReader(mode);
    const before = await evidence();
    report('killed-' + mode, before);
    ensure(
      before.seq === off.seq &&
        before.cache === (mode === 'after' ? 6 : mode === 'cache' ? 4 : 5) &&
        before.queue === (mode === 'after' ? 2 : ['mid', 'pending'].includes(mode) ? 1 : 0),
      'crash_point',
    );
    // 自然等待租约。不能改写锁、游标、输入归属或尝试。
    await sleep(['before', 'cache', 'pending'].includes(mode) ? 121000 : 61000);
    await runReader('resume');
    const after = await evidence();
    report('restart-' + mode, after);
    ensure(after.seq === last.seq && after.cache === 6 && after.queue === 2, 'restart');
    sync.onApplicationBootstrap();
    await root.get(MessageProcessor).onModuleInit();
  } // 正常场景只等 Nest 启动的每秒轮询读入两条咨询。
  await waitPage(last);
  ensure((await records('chat_messages')).length === 6, 'page');
  await replay(last);
  report('inbound', [await counts(), await memory.llen(key)]);
  await until(() => metrics.click > 0, 'click', 7600);
  await sleep(900);
  ensure((await memory.llen(key)) === 6, 'cache-actions');
  report('actions', [await verifyCounts([6, 2, 1, 1, 1], 'actions'), 6]);
  const [a] = await records('agent_action_records');
  ensure(
    a?.status === (interrupted ? 'unknown' : 'succeeded') && a.wecom_permit && metrics.click === 1,
    'evidence',
  );
  const [t] = await records('agent_reply_turns');
  if (interrupted) ensure(t.status === 'planned' && !t.delivery_result, 'held');
  else {
    ensure(
      t.status === 'acked' &&
        t.delivery_result?.accepted === 1 &&
        a.wecom_desktop_evidence?.outcome === 'ui_observed',
      'direct',
    );
    const p = {
      route: a.wecom_route,
      turn: t.logical_turn_id,
      action: a.action_id,
      request: a.request_id,
      attempt: a.dispatch_attempt_id,
      session: a.wecom_permit.session,
      permit: a.wecom_permit.permit,
    };
    for (const field of ['session', 'permit', 'request', 'attempt', 'turn', 'action']) {
      const bad = await client.rpc('wecom_observe_reply', { p: { ...p, [field]: 'wrong' } });
      ensure(!bad.error && bad.data === false, 'mismatched_' + field);
    }
    const again = await client.rpc('wecom_observe_reply', { p });
    ensure(!again.error && again.data === true, 'repeat_receipt');
    report('ui-observed-before-archive', await verifyCounts([6, 2, 1, 1, 1], 'direct_ack'));
  }
  const foreign = await client.rpc('append_agent_reply_callback', {
    p_input: {
      corpId,
      accountId: imBotId,
      chatId,
      requestId: a.request_id,
      messageId: 'cross-route',
      text: reply,
      messageType: 7,
    },
  });
  ensure(!foreign.error && foreign.data === false, 'cross_route_callback');
  report('cross-route-rejected', await verifyCounts([6, 2, 1, 1, 1], 'foreign_evidence'));
  const active = session;
  const callback = add(7, true, 'ext_demo', reply);
  await waitPage(callback);
  await until(async () => (await records('chat_messages')).length === 7, 'self');
  await replay(callback);
  ensure((await memory.llen(key)) === 7, 'cache-self');
  report('self', [await verifyCounts([7, 2, 1, 1, 1], 'self'), 7]);
  const confirm = {
    corpId,
    requestId: a.request_id,
    attemptId: a.dispatch_attempt_id,
    messageId: (await records('chat_messages')).find((m) => m.upstream_msgid === callback.msgid)
      .message_id,
    verifiedOriginalAttempt: true,
  };
  const receipt = (await records('chat_messages')).find((m) => m.message_id === confirm.messageId);
  ensure(a.intent.parameters.text === receipt.content, 'approved_text');
  const path = config + '/confirm-receipt';
  await request(path, { ...confirm, corpId: 'wrong' }, 'admin', true);
  await request(path, confirm, 'other', true);
  await request(prefix + 'revoke', {}, 'owner');
  await active.stop();
  await hosting(false);
  ensure(!(await mine()).hostingEnabled, 'disconnected');
  if (mode === 'ambiguous') {
    const ambiguous = add(8, true, 'ext_demo', reply);
    await waitPage(ambiguous);
    await until(async () => (await records('chat_messages')).length === 8, 'duplicate');
    await request(path, confirm, 'admin', true);
    const held = await verifyCounts([8, 2, 1, 1, 1], 'ambiguous');
    ensure(
      held.actions[0][0] === 'unknown' && !held.turn[0][1] && held.click === 1,
      'ambiguous_hold',
    );
    report('ambiguous', held);
  } else {
    if (interrupted) {
      await Promise.all([request(path, confirm), request(path, confirm)]);
      report('confirmed', await counts());
    }
    for (let i = 0; i < 2; i++) {
      await root.get(ActionRecoveryService).recoverDue();
      await root.get(ReplyRecoveryService).recoverDue();
    }
    report('recovered', await counts());
    ensure((await records('agent_reply_turns'))[0].delivery_result?.accepted === 1, 'settle');
    const release = () =>
      client.rpc('save_hosting_bindings', {
        p_actor: actors.admin,
        p_tenant: tenantId,
        p_connection_id: 'stride-primary',
        p_member_id: memberId,
        p_peashot: { previousBotId: imBotId },
      });
    ensure(!(await release()).error && !(await mine()), 'unbound_after_receipt');
    await request(prefix + 'ticket', { ...ticket, version: 3 }, 'owner', true);
    await groupSwitch(true);
    const strideKey = runForTenant(tenantId, () => buildChatHistoryCacheKey('stride-chat-81002'));

    const post = (data: object) => request('/message', data);
    await sleep(30);
    for (const n of [1, 2, 3]) await post(callbackFor(n, '81002', n === 2));
    await warm('stride-chat-81002');
    const disabled = callbackFor(4);
    await post(disabled);
    await post(disabled);
    ensure((await memory.llen(strideKey)) === 4, 'cache-stride-off');
    report('stride-off', [await verifyCounts([11, 2, 1, 1, interrupted ? 2 : 1], 'stride-off'), 4]);
    await groupSwitch(false);
    await post(disabled);
    await sleep(25);
    const archiveCopy = (cb: ReturnType<typeof callbackFor>, seq: string): ArchiveRow => ({
      seq,
      msgid: cb.messageId,
      action: 'send',
      from: cb.externalUserId,
      tolist: [cb.botUserId],
      roomid: '',
      msgtime: cb.timestamp,
      msgtype: 'text',
      text: { content: cb.payload.text },
    });
    await post(callbackFor(5));
    const second = callbackFor(6);
    await post(second);
    await replay(archiveCopy(second, '101'));
    await post(second);
    report('stride-queued', [await counts(), await memory.llen(strideKey)]);
    await until(() => metrics.stride === 1, 'stride', 10500);
    await sleep(600);
    ensure((await memory.llen(strideKey)) === 6, 'cache-stride-enabled');
    report('stride-enabled', [
      await verifyCounts([13, 4, 2, 2, interrupted ? 3 : 2], 'stride-enabled'),
      6,
    ]);
    const sent = callbackFor(7, '81002', true);
    await post(sent);
    await post(sent);
    ensure((await memory.llen(strideKey)) === 7, 'cache-stride-self');
    report('stride-self', [
      await verifyCounts([14, 4, 2, 2, interrupted ? 3 : 2], 'stride-self'),
      7,
    ]);
    // 官方先到时沿用存档主键。经 Redis 序列化后仍须用 Stride 原始消息号复核归属。
    const third = callbackFor(8, '81003');
    const copy = archiveCopy(third, '102');
    await replay(copy);
    await post(third);
    await replay(copy);
    await post(third);
    await until(() => metrics.stride === 2, 'independent_stride', 10500);
    await sleep(650);
    const final = await verifyCounts([15, 5, 3, 3, interrupted ? 4 : 3], 'independent_stride');
    ensure(
      final.turn.every((t) => t[1] === 1) &&
        final.actions.every((t) => t[0] === 'succeeded') &&
        metrics.model === 3,
      'settled_all',
    );
    const original = (await records('agent_action_records')).find(
      (row) => row.dispatch_attempt_id === a.dispatch_attempt_id,
    );
    ensure(
      original?.wecom_route?.channel === 'wecom-peashot' &&
        original?.wecom_permit?.permit === a.wecom_permit.permit,
      'original_route',
    );
    const history = await records('chat_messages');
    const inputs = await records('agent_reply_inputs');
    for (const cb of [second, third]) {
      const linked = history.filter((row) => row.upstream_msgid === cb.messageId);
      ensure(
        linked.length === 1 &&
          linked[0].stride_chat_id === cb.chatId &&
          (linked[0].message_id === cb.messageId) === (cb === second) &&
          inputs.filter((row) => row.message_id === linked[0].message_id).length === 1,
        'dual_source_input',
      );
    }
    ensure(
      history.filter((row) => row.im_bot_id === imBotId && row.channel_type === 'wecom-peashot')
        .length === 7,
      'original_sources',
    );
    ensure(
      (await redis.get('test:wecom:archive:seq:{' + corpId + '}')) === callback.seq,
      'original_cursor',
    );
    report('independent_stride', final);
    if (mode === 'e2e') {
      const snapshot = await directory.read();
      const sh = snapshot.corps.find((c) => c.corpId === shanghai);
      const duplicate = rows[4];
      shRows.push(duplicate);
      await until(
        async () =>
          (await redis.get('test:wecom:archive:seq:{' + sh.corpId + '}')) === duplicate.seq,
        'second_reader',
      );
      await redis.del('test:wecom:archive:seq:{' + sh.corpId + '}');
      await until(
        async () =>
          (await redis.get('test:wecom:archive:seq:{' + sh.corpId + '}')) === duplicate.seq,
        'second_replay',
      );
      const same = (await records('chat_messages')).filter(
        (row) => row.upstream_msgid === duplicate.msgid,
      );
      ensure(
        same.length === 2 &&
          new Set(same.map((row) => row.tenant_id)).size === 2 &&
          new Set(same.map((row) => row.chat_id)).size === 2,
        'same_employee',
      );
      report(
        'same-employee',
        await verifyCounts([16, 5, 3, 3, interrupted ? 4 : 3], 'same_employee'),
      );
    }
    ensure(
      metrics.click === 1 && metrics.stride === 2 && metrics.core === 3 && metrics.guard === 3,
      'dispatch_counts',
    );
  }
  if (!lifecycle) await sync.onModuleDestroy();
  await app.close();
  if (!lifecycle) await root.close();
}
main()
  .then(() => process.exit(0))
  .catch(async (err) => {
    report('failure', [
      err.name,
      /^fixture_/.test(err.message)
        ? err.message
        : err.message?.match(/[a-zA-Z0-9_]{5,}/g)?.slice(0, 8),
      err.stack
        ?.split('\n')
        .slice(1, 4)
        .map((line: string) => line.match(/[\w.-]+\.ts:\d+/)?.[0]),
      [...errors].slice(0, 60),
    ]);
    report('counts', await counts().catch(() => metrics));
    process.exit(1);
  });
