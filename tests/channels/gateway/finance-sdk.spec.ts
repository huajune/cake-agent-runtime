import { constants, generateKeyPairSync, publicEncrypt } from 'node:crypto';
import { mkdtemp, writeFile, rm, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadKeys,
  readFinancePage,
  type FinanceNative,
} from '@channels/adapters/wecom-peashot/finance-sdk';
import {
  financePage,
  uint64,
  type ArchiveRow,
} from '@channels/adapters/wecom-peashot/finance-sdk.types';

const row = (n: number, fields: Partial<ArchiveRow> = {}): ArchiveRow => ({
  seq: String(9007199254740992n + BigInt(n)),
  msgid: String(n),
  action: 'send',
  msgtime: 100,
  roomid: '',
  from: 'external',
  tolist: ['employee'],
  msgtype: 'text',
  text: { content: 'fixture' },
  ...fields,
});
it('以 2048 位 PKCS#1、PKCS#8 两版本密钥验证 SDK 原始 JSON、精确游标及整页失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fixture-finance-'));
  try {
    const privateKeys: Record<string, string> = {};
    const items = ['pkcs1', 'pkcs8'].map((type, i) => {
      const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const encrypt_random_key = publicEncrypt(
        { key: pair.publicKey, padding: constants.RSA_PKCS1_PADDING },
        Buffer.from('key' + i),
      ).toString('base64');
      const path = join(dir, String(i));
      privateKeys[i + 1] = path;
      return {
        pem: pair.privateKey.export({ format: 'pem', type: type as 'pkcs1' | 'pkcs8' }),
        path,
        encrypted: {
          publickey_ver: i + 1,
          msgid: String(i),
          encrypt_random_key,
          encrypt_chat_msg: String(i),
          seq: i ? '18446744073709551615' : '9007199254740995',
        },
      };
    });
    for (const { pem, path } of items) await writeFile(path, pem, { mode: 0o600 });
    const keys = await loadKeys(privateKeys);
    const original = JSON.stringify({
      errcode: 0,
      chatdata: items.map((i) => i.encrypted),
    }).replace(/"seq":"(\d+)"/g, '"seq":$1');
    let raw = original,
      fault = '';
    const buffers: Buffer[] = [];
    const start = '9007199254740993';
    const native: FinanceNative = {
      pull: (s) => {
        if (s !== 9007199254740993n) throw new Error();
        return raw;
      },
      decrypt: (key, i) => {
        if (!key.equals(Buffer.from('key' + i + '\0'))) throw new Error();
        buffers.push(key);
        if (i === '1' && fault === 'decrypt') throw new Error('fixture-sensitive');
        return JSON.stringify(row(Number(i), { msgid: fault === 'id' && i === '1' ? 'other' : i }));
      },
      close: () => {},
    };
    const page = financePage.parse(readFinancePage(native, keys, start));
    expect(page.rows.map((r) => r.seq)).toEqual(['9007199254740995', '18446744073709551615']);
    for (const bad of ['18446744073709551616', '-1', '9e20', '0', '9007199254740995', '1.5']) {
      raw = original.replace('18446744073709551615', bad);
      expect(() => readFinancePage(native, keys, start)).toThrow('finance_page');
    }
    for (const malformed of [
      '{}',
      'null',
      '{"errcode":0}',
      original.replace('"msgid":"1"', '"msgid":"0"'),
    ]) {
      raw = malformed;
      expect(() => readFinancePage(native, keys, start)).toThrow('finance_page');
    }
    raw = '{"errcode":10010,"chatdata":[]}';
    expect(() => readFinancePage(native, keys, start)).toThrow('finance_expired');
    raw = '{"errcode":0,"chatdata":[]}';
    expect(readFinancePage(native, keys, start).rows).toEqual([]);
    raw = original;
    fault = 'id';
    expect(() => readFinancePage(native, keys, start)).toThrow('finance_record');
    fault = 'decrypt';
    expect(() => readFinancePage(native, keys, start)).toThrow('finance_decrypt');
    expect(buffers.every((b) => b.every((byte) => !byte))).toBe(true);
    keys.delete(2);
    expect(() => readFinancePage(native, keys, start)).toThrow('finance_key');
    expect(uint64.safeParse('18446744073709551616').success).toBe(false);
    await symlink(items[0].path, join(dir, 'link'));
    await expect(loadKeys({ 1: join(dir, 'link') })).rejects.toThrow();
    await chmod(items[0].path, 0o644);
    await expect(loadKeys(privateKeys)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
