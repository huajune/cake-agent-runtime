import {
  constants,
  createHash,
  createPrivateKey,
  privateDecrypt,
  type KeyObject,
} from 'node:crypto';
import { open, constants as fs } from 'node:fs/promises';
import * as koffi from 'koffi';
import { z } from 'zod';
import { protectedFile } from './finance-files';
import {
  archiveRecord,
  maxMediaBytes,
  mediaId,
  FinanceError,
  messageId,
  PAGE_SIZE,
  uint64,
  validateOrder,
  type FinanceConfig,
  type FinancePage,
} from './finance-sdk.types';

// 腾讯 Linux v4，20261022。换版时一起复核 C 头文件和两份动态库摘要。
const digests = new Map([
  ['arm64', '30f2a637d6bc0e47a81ec49d6f5d15dbe009ac5682a3c3a44d68024665f74655'],
  ['x64', 'd6738cc1c0182d7c89ddad8fd492fac1a6fac111a8efb32d65f9778917501cc2'],
]);

export interface FinanceNative {
  pull(seq: bigint): string;
  decrypt(key: Buffer, body: string): string;
  close(): void;
  media?(id: string): Buffer;
}

const pullSeconds = 5;

// 仅在独立子进程加载。用同一文件描述符校验和打开库，避免路径被替换。
export async function nativeSdk(config: FinanceConfig): Promise<FinanceNative> {
  if (process.platform !== 'linux' || !digests.has(process.arch)) throw new FinanceError('load');
  const file = await open(config.financeLibrary, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
  let lib: koffi.LibraryHandle;
  try {
    const st = await file.stat();
    if (
      !st.isFile() ||
      st.size > 64 * 1024 * 1024 ||
      createHash('sha256')
        .update(await file.readFile())
        .digest('hex') !== digests.get(process.arch)
    )
      throw new FinanceError('load');
    lib = koffi.load('/proc/self/fd/' + file.fd);
  } finally {
    await file.close();
  }
  const newSdk = lib.func('void * NewSdk()');
  const init = lib.func('int Init(void *, const char *, const char *, const char *)');
  const get = lib.func(
    'int GetChatData(void *, unsigned long long, unsigned int, const char *, const char *, int, void *)',
  );
  const decrypt = lib.func('int DecryptData(const char *, const char *, void *)');
  const newSlice = lib.func('void * NewSlice()');
  const content = lib.func('void * GetContentFromSlice(void *)');
  const length = lib.func('int GetSliceLen(void *)');
  const free = lib.func('void FreeSlice(void *)');
  const destroy = lib.func('void DestroySdk(void *)');
  const readMedia = lib.func(
    'int GetMediaData(void *, const char *, const char *, const char *, const char *, int, void *)',
  );
  const allocMedia = lib.func('void * NewMediaData()');
  const freeMedia = lib.func('void FreeMediaData(void *)');
  const mediaData = lib.func('void * GetData(void *)');
  const mediaSize = lib.func('uint64_t GetDataLen(void *)');
  const nextIndex = lib.func('void * GetOutIndexBuf(void *)');
  const indexSize = lib.func('uint64_t GetIndexLen(void *)');
  const finished = lib.func('int IsMediaDataFinish(void *)');
  const sdk: bigint = newSdk();
  if (!sdk) throw new FinanceError('load');
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      destroy(sdk);
    }
  };
  try {
    checkStatus(init(sdk, config.corpId, config.archiveSecret, config.certPath ?? ''), 'init');
  } catch (e) {
    close();
    if (e instanceof FinanceError) throw e;
    throw new FinanceError('init');
  }

  function slice(stage: 'pull' | 'decrypt', call: (ptr: bigint) => number): string {
    if (closed) throw new FinanceError('closed');
    const ptr: bigint = newSlice();
    if (!ptr) throw new FinanceError(stage);
    try {
      checkStatus(call(ptr), stage);
      const size: number = length(ptr);
      const buf: bigint = content(ptr);
      if (!buf || size <= 0 || size > 32 * 1024 * 1024) throw new FinanceError(stage);
      return new TextDecoder('utf-8', { fatal: true }).decode(koffi.view(buf, size));
    } finally {
      free(ptr);
    }
  }
  return {
    pull(seq) {
      return slice('pull', (out) => get(sdk, seq, PAGE_SIZE, '', '', pullSeconds, out));
    },
    media(id) {
      if (closed) throw new FinanceError('closed');
      mediaId.parse(id);
      const parts: Buffer[] = [];
      let cursor = '',
        total = 0;
      // SDK 分片和索引的指针随 MediaData 释放失效，循环内复制。
      for (let i = 0; i < 64; i++) {
        const ptr: bigint = allocMedia();
        if (!ptr) throw new FinanceError('pull');
        try {
          checkStatus(readMedia(sdk, cursor, id, '', '', pullSeconds, ptr), 'pull');
          const size = Number(mediaSize(ptr)),
            bytes: bigint = mediaData(ptr);
          if (!bytes || size <= 0 || (total += size) > maxMediaBytes)
            throw new FinanceError('pull');
          parts.push(Buffer.from(new Uint8Array(koffi.view(bytes, size))));
          if (finished(ptr) === 1) return Buffer.concat(parts, total);
          const n = Number(indexSize(ptr)),
            index: bigint = nextIndex(ptr);
          if (!index || n <= 0 || n > 8192) throw new FinanceError('pull');
          const next = new TextDecoder('utf-8', { fatal: true }).decode(koffi.view(index, n));
          if (next === cursor || next.includes('\0')) throw new FinanceError('pull');
          cursor = next;
        } finally {
          freeMedia(ptr);
        }
      }
      throw new FinanceError('pull');
    },
    decrypt: (key, body) => slice('decrypt', (out) => decrypt(key, body, out)),
    close,
  };
}

function checkStatus(code: number, stage: 'init' | 'pull' | 'decrypt'): void {
  if (code === 0) return;
  throw new FinanceError(
    code === 10010 ? 'expired' : code === 10011 ? 'certificate' : code === 10009 ? 'ip' : stage,
  );
}

export async function loadKeys(
  paths: FinanceConfig['privateKeys'],
): Promise<Map<number, KeyObject>> {
  const keys = new Map<number, KeyObject>();
  for (const [version, path] of Object.entries(paths)) {
    const pem = await protectedFile(path, 16384);
    try {
      if (
        !/^-----BEGIN (RSA )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END \1PRIVATE KEY-----\s*$/.test(
          pem.toString('utf8'),
        )
      )
        throw new FinanceError('key');
      const key = createPrivateKey(pem);
      if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== 2048)
        throw new FinanceError('key');
      keys.set(Number(version), key);
    } finally {
      pem.fill(0);
    }
  }
  return keys;
}

const envelope = z.object({
  seq: uint64,
  msgid: messageId,
  publickey_ver: z.int().positive().max(0xffffffff),
});
const pageSchema = z.object({
  errcode: z.literal(0),
  chatdata: z
    .array(
      envelope.extend({
        encrypt_random_key: z.string().length(344),
        encrypt_chat_msg: z
          .string()
          .min(1)
          .refine((s) => !s.includes('\0')),
      }),
    )
    .max(PAGE_SIZE),
});

// Node 24 的 reviver 直接提供原始 JSON 数字词元，绝不从已舍入的 number 恢复 seq。
function decodePage(raw: string): unknown {
  const parsed: unknown = JSON.parse(
    raw,
    (name: string, value: unknown, context?: { source?: string }) => {
      if (name !== 'seq' || typeof value !== 'number') return value;
      if (!context?.source) throw new FinanceError('page');
      return context.source;
    },
  );
  const status = z.object({ errcode: z.int() }).parse(parsed);
  checkStatus(status.errcode, 'pull');
  return parsed;
}

function parsePage(raw: string, seq: string): z.infer<typeof pageSchema>['chatdata'] {
  const { chatdata } = pageSchema.parse(decodePage(raw));
  validateOrder(seq, chatdata);
  return chatdata;
}

function randomKey(key: KeyObject, encoded: string): Buffer {
  const data = Buffer.from(encoded, 'base64');
  if (!key || data.length !== 256 || data.toString('base64') !== encoded)
    throw new FinanceError('key');
  const plaintext = privateDecrypt({ key, padding: constants.RSA_PKCS1_PADDING }, data);
  try {
    if (!plaintext.length || plaintext.includes(0)) throw new FinanceError('key');
    // const char* 需要终止符。解密后立即清理本次调用使用的缓冲。
    return Buffer.concat([plaintext, Buffer.alloc(1)]);
  } finally {
    plaintext.fill(0);
  }
}

export function readFinancePage(
  native: FinanceNative,
  keys: Map<number, KeyObject>,
  seq: string,
): FinancePage {
  let phase: FinanceError['stage'] = 'pull';
  try {
    const raw = native.pull(BigInt(uint64.parse(seq)));
    phase = 'page';
    const items = parsePage(raw, seq);
    const rows: FinancePage['rows'] = [];
    for (const item of items) {
      phase = 'key';
      const key = randomKey(keys.get(item.publickey_ver), item.encrypt_random_key);
      phase = 'decrypt';
      let plain: string;
      try {
        plain = native.decrypt(key, item.encrypt_chat_msg);
      } finally {
        key.fill(0);
      }
      phase = 'record';
      const record = archiveRecord.parse(JSON.parse(plain));
      if (record.msgid !== item.msgid) throw new FinanceError('record');
      rows.push({ ...record, seq: item.seq });
    }
    return { rows };
  } catch (error) {
    throw new FinanceError(error instanceof FinanceError ? error.stage : phase);
  }
}
