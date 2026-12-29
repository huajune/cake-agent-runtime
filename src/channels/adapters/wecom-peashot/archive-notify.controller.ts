import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Header,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Public, RawResponse } from '@infra/server/response/decorators/api-response.decorator';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { ArchiveSync } from './archive-sync.service';
import { ArchiveSource, type CallbackSettings } from './archive-source';

const query = z.object({
  timestamp: z.string().regex(/^\d{10}$/),
  nonce: z.string().min(1).max(128),
  msg_signature: z.string().regex(/^[a-f0-9]{40}$/),
});
function field(xml: string, name: string) {
  if (typeof xml !== 'string' || xml.length > 65536 || /<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new Error();
  const parts = xml.split('<' + name + '>');
  if (parts.length !== 2 || !parts[1].includes('</' + name + '>')) throw new Error();
  const value = parts[1].split('</' + name + '>')[0].trim();
  const result =
    value.startsWith('<![CDATA[') && value.endsWith(']]>') ? value.slice(9, -3) : value;
  if (/[<>]/.test(result)) throw new Error();
  return result;
}
export function decodeCallback(
  settings: CallbackSettings,
  corp: string,
  raw: unknown,
  encrypted: string,
) {
  const { timestamp, nonce, msg_signature } = query.parse(raw);
  if (
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !encrypted ||
    encrypted.length > 65536 ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(encrypted)
  )
    throw new Error();
  const mac = createHash('sha1')
    .update([settings.token, timestamp, nonce, encrypted].sort().join(''))
    .digest();
  if (!timingSafeEqual(mac, Buffer.from(msg_signature, 'hex'))) throw new Error();
  const key = Buffer.from(settings.aesKey + '=', 'base64');
  const cipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false);
  const bytes = Buffer.concat([cipher.update(Buffer.from(encrypted, 'base64')), cipher.final()]);
  const pad = bytes.at(-1);
  if (!pad || pad > 32 || bytes.length % 32 || !bytes.subarray(-pad).every((b) => b === pad))
    throw new Error();
  const end = 20 + bytes.readUInt32BE(16);
  if (end > bytes.length - pad || bytes.subarray(end, -pad).toString() !== corp) throw new Error();
  return bytes.subarray(20, end).toString();
}

@Public()
@Controller('channels/wecom-peashot/archive/:corpId')
export class ArchiveNotifyController {
  private readonly received = new Map<string, number>();
  constructor(
    private readonly directory: WecomDirectoryService,
    private readonly source: ArchiveSource,
    private readonly sync: ArchiveSync,
  ) {}
  private async resolve(id: string) {
    if (!this.sync.enabled()) throw new Error();
    const corp = (await this.directory.read()).corps.find(
      (c) => c.corpId === id && !!c.credentialRef,
    );
    if (!corp) throw new Error();
    const { callback } = await this.source.secrets(corp);
    if (!callback) throw new Error();
    return { corp, callback };
  }
  @Get()
  @RawResponse()
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async verify(@Param('corpId') id: string, @Query() q: Record<string, string>) {
    try {
      return decodeCallback((await this.resolve(id)).callback, id, q, q.echostr);
    } catch {
      throw new ForbiddenException('invalid_callback');
    }
  }
  @Post()
  @RawResponse()
  @HttpCode(200)
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async notify(
    @Param('corpId') id: string,
    @Query() q: Record<string, string>,
    @Body() body: string,
  ) {
    try {
      const { corp, callback } = await this.resolve(id);
      const xml = decodeCallback(callback, id, q, field(body, 'Encrypt'));
      if (
        field(xml, 'ToUserName') !== id ||
        field(xml, 'MsgType') !== 'event' ||
        field(xml, 'Event') !== 'msgaudit_notify' ||
        (callback.agentId && field(xml, 'AgentID') !== callback.agentId)
      )
        throw new Error();
      const now = Date.now();
      for (const [key, until] of this.received) if (until <= now) this.received.delete(key);
      const key = id + '/' + q.msg_signature;
      if (!this.received.has(key) && this.received.size < 4096) {
        this.received.set(key, now + 600000);
        void this.sync.wake(corp);
      }
      return 'success';
    } catch {
      throw new ForbiddenException('invalid_callback');
    }
  }
}
