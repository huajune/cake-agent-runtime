import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  FinanceError,
  financeResponse,
  uint64,
  validateOrder,
  type FinancePage,
  type FinanceConfig,
} from './finance-sdk.types';

function startWorker(): ChildProcess {
  const source = __filename.endsWith('.ts');
  return fork(join(__dirname, source ? 'finance-worker.ts' : 'finance-worker.js'), [], {
    env: {},
    execArgv: source ? ['-r', require.resolve('ts-node/register/transpile-only')] : [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  });
}

interface Pending {
  id: string;
  seq: string;
  timer: NodeJS.Timeout;
  media: boolean;
  resolve: (page: FinancePage | Buffer) => void;
  reject: (error: FinanceError) => void;
}

// 一个主体的一个凭据版本独占一个子进程。只有下一次有租约的读取才触发重启。
export class FinanceClient {
  private child?: ChildProcess;
  private scope?: string;
  private pending?: Pending;
  private closed = false;
  private failures = 0;
  private retryAt = 0;
  private closing?: Promise<void>;

  constructor(
    private readonly start = startWorker,
    private readonly timeoutMs = 12000,
  ) {}

  async page(config: FinanceConfig, seq: string): Promise<FinancePage> {
    const page = await this.request(config, seq);
    if (Buffer.isBuffer(page)) throw new FinanceError('ipc');
    return page;
  }
  async media(config: FinanceConfig, media: string): Promise<Buffer> {
    const data = await this.request(config, '0', media);
    if (!Buffer.isBuffer(data)) throw new FinanceError('ipc');
    return data;
  }
  private async request(
    config: FinanceConfig,
    seq: string,
    media?: string,
  ): Promise<FinancePage | Buffer> {
    uint64.parse(seq);
    if (this.closed) throw new FinanceError('closed');
    if (this.pending) throw new FinanceError('busy');
    const scope = createHash('sha256').update(JSON.stringify(config)).digest('hex');
    if (this.scope && this.scope !== scope) throw new FinanceError('ipc');
    this.scope = scope;
    if (this.failures >= 4) throw new FinanceError('suspended');
    if (Date.now() < this.retryAt) throw new FinanceError('backoff');
    const first = !this.child;
    if (first) {
      try {
        const child = this.start();
        this.child = child;
        child.on('error', () => this.abort(child, 'exit'));
        child.once('exit', () => this.abort(child, 'exit'));
        child.once('disconnect', () => this.abort(child, 'exit'));
        child.on('message', (raw) => this.receive(child, raw));
      } catch {
        this.backoff();
        throw new FinanceError('exit');
      }
    }
    const child = this.child;
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.abort(child, 'timeout'), this.timeoutMs);
      this.pending = {
        id,
        seq,
        timer,
        resolve,
        reject,
        media: !!media,
      };
      try {
        child.send(
          {
            id,
            seq,
            ...(media && { media }),
            ...(first && { config }),
          },
          (err) => {
            if (err) this.abort(child, 'ipc');
          },
        );
      } catch {
        this.abort(child, 'ipc');
      }
    });
  }

  private receive(child: ChildProcess, raw: unknown): void {
    if (child !== this.child) return;
    const pending = this.pending;
    try {
      const reply = financeResponse.parse(raw);
      if (!pending || reply.id !== pending.id) return this.abort(child, 'ipc');
      if ('error' in reply) {
        if (reply.fatal || reply.error === 'ipc') return this.abort(child, reply.error);
        this.clear()?.reject(new FinanceError(reply.error));
        return;
      }
      if ('media' in reply) {
        if (!pending.media) return this.abort(child, 'ipc');
        this.clear()?.resolve(reply.media);
        return;
      }
      if (pending.media) return this.abort(child, 'ipc');
      validateOrder(pending.seq, reply.page.rows);
      this.failures = 0;
      this.clear()?.resolve(reply.page);
    } catch {
      this.abort(child, 'ipc');
    }
  }

  private clear(): Pending | undefined {
    const p = this.pending;
    this.pending = undefined;
    if (p) clearTimeout(p.timer);
    return p;
  }
  private backoff(): void {
    this.retryAt = Date.now() + 1000 * 2 ** this.failures++;
  }
  private abort(child: ChildProcess, stage: FinanceError['stage']): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.clear()?.reject(new FinanceError(stage));
    if (!this.closed) this.backoff();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.clear()?.reject(new FinanceError('closed'));
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    this.closing = new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      if (child.connected) child.disconnect();
    });
    return this.closing;
  }
}
