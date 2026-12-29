import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { corpIdSchema } from '../../../types/wecom-channel';

export const PAGE_SIZE = 100;
export const uint64 = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .refine((s) => BigInt(s) <= 18446744073709551615n);
export const absolutePath = z
  .string()
  .max(4096)
  .refine((s) => isAbsolute(s) && !s.includes('\0'));
export const secret = z.string().regex(/^[!-~]{1,512}$/);
const version = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .refine((s) => Number(s) <= 0xffffffff);
export const financeConfig = z.strictObject({
  corpId: corpIdSchema,
  archiveSecret: secret,
  financeLibrary: absolutePath,
  certPath: absolutePath.optional(),
  privateKeys: z.record(version, absolutePath).refine((keys) => Object.keys(keys).length > 0),
});
export type FinanceConfig = z.infer<typeof financeConfig>;
export const messageId = z.string().regex(/^[\x21-\x7e]{1,512}$/);
export const mediaId = z
  .string()
  .min(1)
  .max(8192)
  .refine((id) => !id.includes('\0'));
export const maxMediaBytes = 8 * 1024 * 1024;
const mediaRecord = z.object({
  sdkfileid: mediaId.optional(),
  filesize: z.int().nonnegative().optional(),
  md5sum: z.string().optional(),
});
export const archiveRecord = z.object({
  msgid: messageId,
  action: z.string().min(1),
  from: z.string().optional(),
  tolist: z.array(z.string()).nullable().optional(),
  roomid: z.string().nullable().optional(),
  msgtime: z.int().nonnegative().optional(),
  msgtype: z.string().optional(),
  text: z.object({ content: z.string().max(65536) }).optional(),
  image: mediaRecord.optional(),
  voice: mediaRecord
    .extend({
      voice_size: z.int().optional(),
      play_length: z.number().optional(),
      text: z.string().optional(),
      recognition: z.string().optional(),
    })
    .optional(),
  file: mediaRecord
    .extend({ filename: z.string().optional(), fileext: z.string().optional() })
    .optional(),
  location: z
    .object({
      latitude: z.number(),
      longitude: z.number(),
      title: z.string().optional(),
      address: z.string().optional(),
      zoom: z.number().optional(),
    })
    .optional(),
  emotion: mediaRecord
    .extend({
      imagesize: z.int().optional(),
      width: z.int().optional(),
      height: z.int().optional(),
      type: z.int().optional(),
    })
    .optional(),
  weapp: z
    .object({
      title: z.string().optional(),
      description: z.string().optional(),
      username: z.string().optional(),
      appid: z.string().optional(),
      displayname: z.string().optional(),
    })
    .optional(),
  revoke: z.object({ pre_msgid: z.string().optional() }).optional(),
  user: z.string().optional(),
  time: z.int().optional(),
});
export const archivePage = z.array(archiveRecord.extend({ seq: uint64 })).max(PAGE_SIZE);
export type ArchiveRow = z.infer<typeof archivePage>[number];

export const financePage = z.strictObject({ rows: archivePage });
export type FinancePage = z.infer<typeof financePage>;

const failure = z.enum([
  'load',
  'init',
  'pull',
  'expired',
  'certificate',
  'ip',
  'page',
  'key',
  'decrypt',
  'record',
  'ipc',
  'timeout',
  'exit',
  'backoff',
  'suspended',
  'closed',
  'busy',
]);
export class FinanceError extends Error {
  constructor(readonly stage: z.infer<typeof failure>) {
    super('wecom_finance_' + stage);
  }
}
export const financeRequest = z.strictObject({
  id: z.uuid(),
  seq: uint64,
  config: financeConfig.optional(),
  media: mediaId.optional(),
});
export const financeResponse = z.union([
  z.strictObject({
    id: z.uuid(),
    media: z.instanceof(Buffer).refine((b) => b.length > 0 && b.length <= maxMediaBytes),
  }),
  z.strictObject({ id: z.uuid(), page: financePage }),
  z.strictObject({ id: z.uuid(), error: failure, fatal: z.boolean() }),
]);

export function validateOrder(seq: string, rows: Pick<ArchiveRow, 'seq' | 'msgid'>[]): string {
  let previous = BigInt(uint64.parse(seq));
  const seen = new Set<string>();
  for (const row of rows) {
    const next = BigInt(uint64.parse(row.seq));
    if (next <= previous || !row.msgid || seen.has(row.msgid)) throw new FinanceError('page');
    seen.add(row.msgid);
    previous = next;
  }
  return String(previous);
}
