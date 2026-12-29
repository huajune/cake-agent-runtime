import { fork } from 'node:child_process';
import { FinanceClient } from '@channels/adapters/wecom-peashot/finance-client';
const config = {
  corpId: 'demo',
  privateKeys: { 1: '/nonexistent/example.pem' },
  archiveSecret: 'fake',
  financeLibrary: '/nonexistent/example.so',
};
const normal =
  "let n=0;process.on('message',({id,seq,config})=>{if(!!config!==(++n===1)||process.env.HOME||process.argv.length>1)process.exit(1);process.send({id,page:{rows:[{seq:String(BigInt(seq)+1n),action:'send',msgid:'demo'}]}})})";
function spawnFixture(code = normal) {
  return fork('-e', [code], {
    env: {},
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}
it('真实 fork 只传一次配置，串行关联请求，完整传递 64 位序号并关闭', async () => {
  const start = jest.fn(() => spawnFixture());
  const client = new FinanceClient(start);
  try {
    const first = client.page(config, '9007199254740992');
    await expect(client.page(config, '1')).rejects.toThrow('busy');
    expect((await first).rows[0].seq).toBe('9007199254740993');
    expect((await client.page(config, '18446744073709551614')).rows[0].seq).toBe(
      '18446744073709551615',
    );
    await expect(client.page({ ...config, corpId: 'other' }, '1')).rejects.toThrow('finance_ipc');
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([client.close(), client.close()]);
  }
  await expect(client.page(config, '1')).rejects.toThrow('closed');
});
it.each([
  ['exit', "process.on('message',()=>process.exit(9))"],
  ['ipc', "process.on('message',({id})=>process.send({id,error:'fake-sensitive'}))"],
  [
    'ipc',
    "process.on('message',()=>process.send({id:require('crypto').randomUUID(),error:'pull'}))",
  ],
  ['timeout', "process.on('message',()=>{})"],
])('在途 %s 不会被当成空页，退避后可重启', async (stage, code) => {
  const start = jest
    .fn()
    .mockImplementationOnce(() => spawnFixture(code))
    .mockImplementation(() => spawnFixture());
  const client = new FinanceClient(start, 500);
  try {
    await expect(client.page(config, '0')).rejects.toThrow('finance_' + stage);
    await expect(client.page(config, '0')).rejects.toThrow('backoff');
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    expect((await client.page(config, '10')).rows[0].seq).toBe('11');
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    jest.restoreAllMocks();
    await client.close();
  }
});
it('连续启动失败有限熔断，异常文本不透传', async () => {
  const start = jest.fn(() => {
    throw new Error('sensitive');
  });
  const client = new FinanceClient(start);
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now');
  try {
    for (let i = 0; i < 4; i++) {
      clock.mockReturnValue(now + i * 10000);
      await expect(client.page(config, '0')).rejects.toThrow('finance_exit');
    }
    await expect(client.page(config, '0')).rejects.toThrow('suspended');
    expect(start).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
    await client.close();
  }
});
it('默认 TypeScript worker 缺失密钥时拒绝并退出', async () => {
  const client = new FinanceClient();
  try {
    await expect(client.page(config, '0')).rejects.toThrow('finance_key');
    await expect(client.page(config, '0')).rejects.toThrow('finance_backoff');
  } finally {
    await client.close();
  }
}, 15000);
it('单页缺少密钥不重启进程，按原游标重试', async () => {
  const start = jest.fn(() =>
    spawnFixture(
      "let n=0;process.on('message',({id,seq})=>process.send(++n===1?{id,error:'key',fatal:false}:{id,page:{rows:[]}}))",
    ),
  );
  const client = new FinanceClient(start);
  try {
    await expect(client.page(config, '42')).rejects.toThrow('finance_key');
    await expect(client.page(config, '42')).resolves.toEqual({ rows: [] });
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
  }
});

it('关闭拒绝在途请求，子进程不再复用', async () => {
  const client = new FinanceClient(() => spawnFixture("process.on('message',()=>{})"));
  const pending = expect(client.page(config, '0')).rejects.toThrow('closed');
  await Promise.all([client.close(), pending]);
});

it('通过子进程按 sdkfileid 读取媒体字节，不把媒体响应当作消息页', async () => {
  const client = new FinanceClient(() =>
    spawnFixture(
      "process.on('message',({id,media})=>process.send({id,media:Buffer.from(media==='sample'?[255,216,255,0]:[0])}))",
    ),
  );
  try {
    await expect(client.media(config, 'sample')).resolves.toEqual(Buffer.from([255, 216, 255, 0]));
    await expect(client.page(config, '0')).rejects.toThrow('finance_ipc');
  } finally {
    await client.close();
  }
});
