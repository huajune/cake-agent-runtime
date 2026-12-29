// 只在 Cake 成品镜像内手动执行。挂到 /app/finance-native.mts，使用 Node 24 内置类型擦除。
// 不接受任何真实配置。容器必须 --network none、--read-only、--tmpfs /tmp。
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import type { nativeSdk } from '@channels/adapters/wecom-peashot/finance-sdk';
import type { ArchiveSource } from '@channels/adapters/wecom-peashot/archive-source';

async function offlineSmoke() {
  assert.equal(process.platform, 'linux');
  assert.ok(
    Object.values(os.networkInterfaces())
      .flat()
      .every((a) => a.internal),
  );
  assert.ok(global.gc);
  const root = '/app/dist/channels/adapters/wecom-peashot/';
  const open: typeof nativeSdk = (await import(root + 'finance-sdk.js')).nativeSdk;
  const Source: typeof ArchiveSource = (await import(root + 'archive-source.js')).ArchiveSource;
  const dir = fs.mkdtempSync('/tmp/offline-fixture-');
  const file = dir + '/fixture';
  const config = {
    corpId: 'offline',
    archiveSecret: 'offline',
    financeLibrary: '/sdk/libWeWorkFinanceSdk_C.so',
    certPath: '/app/finance-ca.pem',
    privateKeys: { 1: file },
  };
  const rss: number[] = [];
  const source = new Source({
    get: (k: string) =>
      k === 'WECOM_ARCHIVE_CREDENTIAL_DIR'
        ? dir
        : k === 'WECOM_ARCHIVE_ENABLED'
          ? 'true'
          : undefined,
  } as never);
  const corp = {
    name: 'fixture',
    corpId: config.corpId,
    archiveConnectionId: 'offline',
    credentialRef: 'fixture',
    revision: 1,
  };
  try {
    const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    fs.writeFileSync(file, key.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    fs.writeFileSync(
      dir + '/fixture.json',
      JSON.stringify({ ...config, customerSecret: 'offline' }),
      { mode: 0o600 },
    );
    await source.verifyConfiguration(corp);
    const sdk = await open(config);
    try {
      for (let i = 0; i < 5; i++) {
        for (let j = 0; j < 1000; j++)
          assert.throws(() => sdk.decrypt(Buffer.from('invalid\0'), 'invalid'), /finance_decrypt/);
        global.gc();
        rss.push(process.memoryUsage.rss());
      }
    } finally {
      sdk.close();
      sdk.close();
    }
    assert.throws(() => sdk.pull(0n), /finance_closed/);
    for (const seq of ['0', '18446744073709551615'])
      await assert.rejects(source.page(corp, seq), /finance_pull/);
    console.log(
      JSON.stringify({
        arch: process.arch,
        node: process.version,
        offlineInvalidDecrypt: 5000,
        rss,
        offlineFailures: 2,
      }),
    );
  } finally {
    await source.onModuleDestroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
offlineSmoke().catch(() => {
  console.error('offline_smoke_failed');
  process.exitCode = 1;
});
