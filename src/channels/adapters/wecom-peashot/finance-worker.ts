import { financeRequest, FinanceError } from './finance-sdk.types';
import { loadKeys, nativeSdk, readFinancePage, type FinanceNative } from './finance-sdk';

// 每个进程只接受一次配置。专用 IPC 禁止从命令行、环境或标准输入加载凭据。
let native: FinanceNative | undefined;
let keys: Awaited<ReturnType<typeof loadKeys>>;
let busy = false;
let closing = false;
function stop(): void {
  closing = true;
  native?.close();
  keys?.clear();
  if (process.connected) process.disconnect();
}
async function receive(raw: unknown): Promise<void> {
  const request = financeRequest.safeParse(raw);
  if (!request.success || busy || closing) return stop();
  const { id, seq, config } = request.data;
  busy = true;
  let stage: FinanceError['stage'] = 'ipc';
  try {
    if (!native) {
      if (!config) throw new FinanceError('ipc');
      stage = 'key';
      keys = await loadKeys(config.privateKeys);
      if (closing) return;
      stage = 'load';
      native = await nativeSdk(config);
      if (closing) return stop();
    } else if (config) throw new FinanceError('ipc');
    if (request.data.media) {
      if (!native.media) throw new FinanceError('ipc');
      process.send({ id, media: native.media(request.data.media) }, (err) => {
        if (err) stop();
      });
      return;
    }
    const page = readFinancePage(native, keys, seq);
    process.send({ id, page }, (err) => {
      if (err) stop();
    });
  } catch (error) {
    if (!process.connected) return stop();
    process.send(
      {
        id,
        error: error instanceof FinanceError ? error.stage : stage,
        fatal: !native,
      },
      (err) => {
        if (err || !native) stop();
      },
    );
  } finally {
    busy = false;
  }
}

if (process.send) {
  process.on('message', (raw) => void receive(raw).catch(stop));
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
