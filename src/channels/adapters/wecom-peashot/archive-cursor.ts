import { Injectable } from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { RedisService } from '@infra/redis/redis.service';
import { corpIdSchema } from '@/types/wecom-channel';
import { z } from 'zod';

import { uint64 } from './finance-sdk.types';
export { uint64 } from './finance-sdk.types';
const keys = (corp: string) =>
  ['seq', 'lease', 'bootstrap', 'retry', 'failures', 'fresh', 'anchor', 'initialized'].map(
    (k) => 'wecom:archive:' + k + ':{' + corpIdSchema.parse(corp) + '}',
  );
const start =
  "if redis.call('exists',KEYS[4])==1 or not redis.call('set',KEYS[2],ARGV[1],'NX','PX',60000) then return '' end " +
  "local seq=redis.call('get',KEYS[1]); if not seq then redis.call('set',KEYS[3],'1'); redis.call('del',KEYS[6]) end " +
  "local stamp=redis.call('get',KEYS[8]); if stamp and stamp~='1' and (not tonumber(stamp) or tonumber(ARGV[2])-tonumber(stamp)>=432000000 or tonumber(ARGV[2])<tonumber(stamp)-30000) then redis.call('del',KEYS[6]); return 'x'..(seq or '0') end " +
  "return (redis.call('exists',KEYS[3])==1 and 'b' or 'r')..(seq or '0')";
const guard = "if redis.call('get',KEYS[2])~=ARGV[1] then return 0 end ";
const finish =
  guard +
  `
  local seq = redis.call('get',KEYS[1])
  if (not seq and ARGV[3]=='0') or (seq or '0')~=ARGV[2]
    or redis.call('exists',KEYS[3])~=tonumber(ARGV[3]) then return 0 end
  local anchor = redis.call('get',KEYS[7])
  if ARGV[6]~='' and (anchor~=ARGV[6] or ARGV[5]=='1') then return 0 end
  if anchor and ARGV[5]=='1' then return 0 end
  -- 旧版本的 1 只代表曾初始化。不用中间页延长已知覆盖窗口。
  local stamp=redis.call('get',KEYS[8])
  if ARGV[5]=='1' or not stamp or stamp=='1' then redis.call('set',KEYS[8],ARGV[8]) end
  redis.call('set',KEYS[1],ARGV[4])
  if ARGV[6]~='' then redis.call('del',KEYS[7]) end
  redis.call('del',KEYS[5])
  if ARGV[5]=='1' then
    redis.call('del',KEYS[3])
    redis.call('set',KEYS[6],ARGV[4]..'/'..ARGV[7],'PX',12000)
  elseif ARGV[5]=='2' and redis.call('get',KEYS[6])==(seq or '0')..'/'..ARGV[7] then
    local ttl=redis.call('pttl',KEYS[6])
    if ttl>0 then redis.call('set',KEYS[6],ARGV[4]..'/'..ARGV[7],'PX',ttl)
    else redis.call('del',KEYS[6]) end
  else redis.call('del',KEYS[6]) end
  return 1
`;
const cooldown =
  guard +
  "local n=redis.call('incr',KEYS[5]); redis.call('expire',KEYS[5],600); redis.call('set',KEYS[4],'1','EX',math.min(60,2^math.min(6,n))); redis.call('del',KEYS[6]); return 1";

@Injectable()
export class ArchiveCursor {
  private readonly checkpoints = new EventEmitter();
  constructor(private readonly redis: RedisService) {}
  // 本进程提交空页时提前唤醒。跨进程仍定时复查，通知本身不能作为追平证据。
  waitForCheckpoint(corp: string, revision: number, pollMs: number): Promise<void> {
    const key = `${corp}/${revision}`;
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.checkpoints.off(key, wake);
        resolve();
      };
      const timer = setTimeout(wake, pollMs);
      this.checkpoints.on(key, wake);
    });
  }
  async acquire(corp: string, revision = 1) {
    const k = keys(corp),
      owner = randomUUID();
    const acquiredAt = Date.now();
    const entry = await this.redis.eval(start, k, [owner, String(acquiredAt)]);
    if (!entry) return;
    let seq = uint64.parse(String(entry).slice(1));
    const expired = String(entry).startsWith('x');
    const history = String(entry).startsWith('b');
    const check = async (script: string, args: string[] = []) => {
      if (Number(await this.redis.eval(script, k, [owner, ...args])) !== 1)
        throw new Error('archive_lease_lost');
    };
    return {
      history,
      expired,
      // 所有实例、通知、补页和重试共用按企业和接口划分的最小调用间隔。
      pace: async (stage: string, ms: number) => {
        if (!ms) return;
        const script =
          "if redis.call('get',KEYS[2])~=ARGV[1] then return -1 end " +
          "local ttl=redis.call('pttl',KEYS[9]); if ttl>0 then return ttl end " +
          "redis.call('set',KEYS[9],'1','PX',ARGV[2]); return 0";
        for (let tries = 0; tries < 3; tries++) {
          const reply = await this.redis.eval(
            script,
            [...k, 'wecom:archive:rate:' + stage + ':{' + corp + '}'],
            [owner, String(ms)],
          );
          if (reply === 0 || reply === '0') return;
          const delay = Number(reply);
          if (!(delay > 0 && delay <= 1000)) break;
          await wait(delay);
        }
        throw new Error('archive_rate_lease_lost');
      },
      get seq() {
        return seq;
      },
      // 保存待核对的单条证据。跨多页或进程中断后仍须看到原锚点，不能因空页解除隔离。
      anchor: async (lookup: () => Promise<{ seq: string; msgid: string } | null>) => {
        const saved = await this.redis.eval("return redis.call('get',KEYS[7]) or ''", k, []);
        if (saved)
          return z
            .object({ seq: uint64, msgid: z.string() })
            .parse(typeof saved === 'string' ? JSON.parse(saved) : saved);
        if (!history || seq !== '0') return null;
        const anchor = await lookup();
        if (anchor)
          await check(guard + "redis.call('set',KEYS[7],ARGV[2]); return 1", [
            JSON.stringify(anchor),
          ]);
        else if (Number(await this.redis.eval("return redis.call('exists',KEYS[8])", k, [])) === 1)
          throw new Error('archive_window_unverified');
        return anchor;
      },
      behind: () => check(guard + "redis.call('del',KEYS[6]); return 1"),
      renew: () => check(guard + "return redis.call('pexpire',KEYS[2],60000)"),
      commit: async (
        next: string,
        empty: boolean,
        covered?: { seq: string; msgid: string },
        preserveFresh = false,
      ) => {
        if (expired) throw new Error('archive_window_unverified');
        if (BigInt(uint64.parse(next)) < BigInt(seq) || empty !== (seq === next))
          throw new Error('archive_progress_invalid');
        await check(finish, [
          seq,
          history ? '1' : '0',
          next,
          empty ? '1' : preserveFresh ? '2' : '0',
          covered ? JSON.stringify(covered) : '',
          String(revision),
          String(acquiredAt),
        ]);
        seq = next;
        if (empty) this.checkpoints.emit(`${corp}/${revision}`);
      },
      failed: () => this.redis.eval(cooldown, k, [owner]),
      release: () => this.redis.eval(guard + "return redis.call('del',KEYS[2])", k, [owner]),
    };
  }
  async fresh(corp: string, revision = 1) {
    return (
      Number(
        await this.redis.eval(
          "local seq=redis.call('get',KEYS[1]); if seq and redis.call('get',KEYS[6])==seq..'/'..ARGV[1] and redis.call('exists',KEYS[3],KEYS[4],KEYS[7])==0 then return 1 end; return 0",
          keys(corp),
          [String(revision)],
        ),
      ) === 1
    );
  }
}
