import { constants, open, lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { absolutePath, type FinanceConfig } from './finance-sdk.types';

async function privateDirectory(path: string): Promise<void> {
  const dir = await lstat(dirname(absolutePath.parse(path)));
  if (!dir.isDirectory() || (dir.mode & 0o777) !== 0o700) throw new Error('private_directory');
}

export async function protectedFile(path: string, limit = 65536): Promise<Buffer> {
  await privateDirectory(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size < 1 || stat.size > limit)
      throw new Error('private_file');
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw new Error('private_changed');
    return bytes;
  } finally {
    await file.close();
  }
}

// 同路径替换 PEM、CA 或动态库也必须更换子进程。密钥字节仅由子进程读取。
export async function financeRevision(config: FinanceConfig): Promise<string> {
  const hash = createHash('sha256').update(JSON.stringify(config));
  const privatePaths = new Set(Object.values(config.privateKeys));
  for (const path of [config.financeLibrary, config.certPath, ...privatePaths]) {
    if (!path) continue;
    const st = await lstat(path, { bigint: true });
    if (!st.isFile() || st.size <= 0n || (st.mode & 0o022n) !== 0n) throw new Error('finance_file');
    if (privatePaths.has(path)) {
      await privateDirectory(path);
      if ((st.mode & 0o777n) !== 0o600n || st.size > 16384n) throw new Error('private_file');
    }
    hash.update([st.dev, st.ino, st.size, st.mode, st.mtimeNs, st.ctimeNs].join(':'));
  }
  return hash.digest('hex');
}
