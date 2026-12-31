import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type WecomCorp, corpIdSchema, wecomId } from '@/types/wecom-channel';
import { OfficialApi, NOT_EXTERNAL_CONTACT, type ApiControl } from './official-api';
import { FinanceClient } from './finance-client';
import { financeRevision, protectedFile } from './finance-files';
import { financeConfig, secret, type ArchiveRow } from './finance-sdk.types';
import type { ContactQuery } from './desktop-contact';

export { archivePage, type ArchiveRow } from './finance-sdk.types';
const callback = z.strictObject({
  token: z.string().min(3).max(128),
  aesKey: z.string().regex(/^[A-Za-z0-9+/]{43}$/),
  agentId: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
});
const credentials = financeConfig.extend({
  customerSecret: secret,
  callback: callback.optional(),
  // 仅可填已确认允许处理、但不进入业务聊天历史的内部员工号。
  excludedEmployees: z.array(wecomId).max(10000).default([]),
});
export type CallbackSettings = z.infer<typeof callback>;
type ArchivePage = {
  rows: ArchiveRow[];
  excludedEmployees: string[];
  revision: string;
};
export type ArchiveDetail = Awaited<ReturnType<OfficialApi['profile']>>['detail'];
interface Client {
  revision: string;
  corpRevision: number;
  tokens: ConstructorParameters<typeof OfficialApi>[3];
  employeesCache?: { ids: Set<string>; until: number };
  consentCache?: Map<string, { since: number; until: number }>;
  profileCache?: Map<string, { detail: ArchiveDetail; until: number }>;
  finance: FinanceClient;
  media?: FinanceClient;
  mediaQueue?: Promise<void>;
}
@Injectable()
export class ArchiveSource implements OnModuleDestroy {
  private readonly clients = new Map<string, Client>();
  private stopped = false;
  constructor(private readonly config: ConfigService) {}

  private async read(c: WecomCorp) {
    const root = this.config.get<string>('WECOM_ARCHIVE_CREDENTIAL_DIR');
    if (!root || !isAbsolute(root) || !c.credentialRef || this.stopped)
      throw new Error('archive_not_configured');
    let raw: Buffer;
    try {
      const file = join(root, wecomId.parse(c.credentialRef) + '.json');
      raw = await protectedFile(file);
      const value = credentials.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)),
      );
      if (value.corpId !== corpIdSchema.parse(c.corpId)) throw new Error();
      // 只传入 Finance 字段，不把客户联系或回调凭据带入子进程。
      const sdk = financeConfig.strip().parse(value);
      const revision = createHash('sha256')
        .update(raw)
        .update(await financeRevision(sdk))
        .digest('hex');
      return { value, sdk, revision };
    } catch {
      await this.drop(c.corpId);
      throw new Error('archive_credentials_invalid');
    } finally {
      raw?.fill(0);
    }
  }

  async verifyConfiguration(c: WecomCorp): Promise<void> {
    await this.read(c);
  }
  async secrets(c: WecomCorp) {
    const { callback } = (await this.read(c)).value;
    return { callback };
  }

  private async session(c: WecomCorp, expected?: string) {
    const info = await this.read(c);
    let client = this.clients.get(c.corpId);
    if (client && (client.revision !== info.revision || client.corpRevision !== c.revision)) {
      await this.drop(c.corpId);
      client = this.clients.get(c.corpId);
    }
    if (
      this.stopped ||
      (expected && expected !== info.revision) ||
      (client && (client.revision !== info.revision || client.corpRevision !== c.revision))
    )
      throw new Error('archive_credentials_changed');
    if (!client) {
      client = {
        revision: info.revision,
        corpRevision: c.revision,
        tokens: new Map(),
        finance: new FinanceClient(),
      };
      this.clients.set(c.corpId, client);
    }
    return { ...info, client };
  }

  async page(c: WecomCorp, seq: string): Promise<ArchivePage> {
    if (this.config.get('WECOM_ARCHIVE_ENABLED') !== 'true') throw new Error('archive_disabled');
    const { sdk, value, client, revision } = await this.session(c);
    const { rows } = await client.finance.page(sdk, seq);
    if (this.clients.get(c.corpId) !== client) throw new Error('archive_credentials_changed');
    return { rows, excludedEmployees: value.excludedEmployees, revision };
  }
  async employees(c: WecomCorp, expected: string, control: ApiControl): Promise<Set<string>> {
    const { value, client } = await this.session(c, expected);
    if (client.employeesCache && client.employeesCache.until > Date.now()) {
      return new Set(client.employeesCache.ids);
    }
    const ids = await new OfficialApi(
      { corpId: c.corpId, connectionId: c.archiveConnectionId },
      value,
      fetch,
      client.tokens,
      control,
    ).employees();
    client.employeesCache = { ids: new Set(ids), until: Date.now() + 30_000 };
    return ids;
  }
  async image(c: WecomCorp, id: string): Promise<string> {
    const { client, sdk } = await this.session(c);
    // SDK worker 只支持单个在途请求。媒体排队，独立于轮询，避免一张图中断存档拉取。
    const media = (client.media ??= new FinanceClient());
    const request = (client.mediaQueue ?? Promise.resolve()).then(() => media.media(sdk, id));
    client.mediaQueue = request.then(
      () => {},
      () => {},
    );
    const bytes = await request;
    if (this.clients.get(c.corpId) !== client) throw new Error('archive_credentials_changed');
    const magic = bytes.subarray(0, 12).toString('hex');
    const kind = magic.startsWith('ffd8ff')
      ? 'jpeg'
      : magic.startsWith('89504e470d0a1a0a')
        ? 'png'
        : magic.startsWith('47494638')
          ? 'gif'
          : magic.startsWith('52494646') && magic.endsWith('57454250')
            ? 'webp'
            : null;
    if (!kind) throw new Error('archive_image_format');
    return 'data:image/' + kind + ';base64,' + bytes.toString('base64');
  }
  async api(c: WecomCorp, q: ContactQuery, expected?: string, control?: ApiControl) {
    if (c.corpId !== q.corpId || c.archiveConnectionId !== q.connectionId)
      throw new Error('archive_scope_invalid');
    const { value, client } = await this.session(c, expected);
    return new OfficialApi(q, value, fetch, client.tokens, control);
  }
  // 仅用于存档分类。授权、派发时的客户身份和头像不从此缓存读取。
  async archiveProfile(
    c: WecomCorp,
    q: ContactQuery,
    expected: string,
    control: ApiControl,
  ): Promise<ArchiveDetail> {
    if (c.corpId !== q.corpId || c.archiveConnectionId !== q.connectionId)
      throw new Error('archive_scope_invalid');
    const { value, client } = await this.session(c, expected);
    const key = `${q.employeeUserId}/${q.externalUserId}`;
    const cache = (client.profileCache ??= new Map());
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.detail;
    const { detail } = await new OfficialApi(q, value, fetch, client.tokens, control).profile();
    if (this.clients.get(c.corpId) !== client) throw new Error('archive_credentials_changed');
    const now = Date.now();
    for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
    if (detail !== NOT_EXTERNAL_CONTACT) cache.set(key, { detail, until: now + 30_000 });
    return detail;
  }
  async archiveConsentTime(c: WecomCorp, q: ContactQuery): Promise<number> {
    if (c.corpId !== q.corpId || c.archiveConnectionId !== q.connectionId)
      throw new Error('archive_scope_invalid');
    const { value, client } = await this.session(c);
    const key = `${q.employeeUserId}:${q.externalUserId}`;
    const hit = client.consentCache?.get(key);
    if (hit && hit.until > Date.now()) return hit.since;
    const since = await new OfficialApi(q, value, fetch, client.tokens).archiveConsentTime();
    (client.consentCache ??= new Map()).set(key, { since, until: Date.now() + 30_000 });
    return since;
  }
  async verifyRevision(c: WecomCorp, expected: string): Promise<void> {
    await this.session(c, expected);
  }
  async retain(corps: WecomCorp[]): Promise<void> {
    const enabled = new Map(corps.map((c) => [c.corpId, c.revision]));
    await Promise.all(
      [...this.clients].map(([id, c]) =>
        enabled.get(id) !== c.corpRevision ? this.drop(id) : undefined,
      ),
    );
  }
  private async drop(id: string): Promise<void> {
    const client = this.clients.get(id);
    this.clients.delete(id);
    client?.tokens.clear();
    await Promise.all([client?.finance.close(), client?.media?.close()]);
  }
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    await this.retain([]);
  }
}
