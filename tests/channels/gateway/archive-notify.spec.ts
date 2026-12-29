import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { ArchiveNotifyController } from '@channels/adapters/wecom-peashot/archive-notify.controller';

function fixture() {
  const key = randomBytes(32),
    token = randomUUID();
  const corp = { corpId: 'one', credentialRef: 'key' };
  const get = jest.fn(async () => ({
    callback: { token, aesKey: key.toString('base64').slice(0, 43), agentId: '100' },
  }));
  const wake = jest.fn(async () => {});
  const handler = new ArchiveNotifyController(
    { read: async () => ({ corps: [corp] }) } as never,
    { secrets: get } as never,
    { enabled: () => true, wake } as never,
  );
  function encrypt(payload: string, receiver = 'one', offset = 0) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(Buffer.byteLength(payload));
    const raw = Buffer.concat([randomBytes(16), len, Buffer.from(payload + receiver)]);
    const n = 32 - (raw.length % 32);
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false);
    const value = Buffer.concat([
      cipher.update(Buffer.concat([raw, Buffer.alloc(n, n)])),
      cipher.final(),
    ]).toString('base64');
    const timestamp = String(Math.floor(Date.now() / 1000) + offset),
      nonce = randomUUID();
    const msg_signature = createHash('sha1')
      .update([token, timestamp, nonce, value].sort().join(''))
      .digest('hex');
    return {
      q: { timestamp, nonce, msg_signature, echostr: value },
      body: '<xml><Encrypt><![CDATA[' + value + ']]></Encrypt></xml>',
    };
  }
  return { handler, corp, get, wake, encrypt };
}
const xml =
  '<xml><ToUserName><![CDATA[one]]></ToUserName><MsgType>event</MsgType><AgentID>100</AgentID><Event>msgaudit_notify</Event></xml>';
it('GET 只回显。合法存档通知重复投递只唤醒一次', async () => {
  const { handler, corp, wake, encrypt } = fixture();
  expect(await handler.verify('one', encrypt('probe').q)).toBe('probe');
  expect(wake).not.toHaveBeenCalled();
  const { q, body } = encrypt(xml);
  await Promise.all([handler.notify('one', q, body), handler.notify('one', q, body)]);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(wake).toHaveBeenCalledWith(corp);
});
it('拒绝停用与未知主体、过期、伪造、错误应用/事件、内外主体错配及重复字段', async () => {
  const { handler, get, wake, encrypt } = fixture();
  const { q, body } = encrypt(xml);
  for (const id of ['missing', 'off'])
    await expect(handler.notify(id, q, body)).rejects.toThrow('invalid_callback');
  expect(get).not.toHaveBeenCalled();
  await expect(handler.notify('one', { ...q, nonce: 'wrong' }, body)).rejects.toThrow(
    'invalid_callback',
  );
  await expect(handler.notify('one', q, body + body)).rejects.toThrow('invalid_callback');
  for (const p of [
    encrypt(xml, 'one', -600),
    encrypt(xml, 'two'),
    encrypt(xml.replace('one', 'two')),
    encrypt(xml.replace('100', '101')),
    encrypt(xml.replace('msgaudit_notify', 'ordinary')),
    encrypt(xml + xml),
  ]) {
    await expect(handler.notify('one', p.q, p.body)).rejects.toThrow('invalid_callback');
  }
  expect(wake).not.toHaveBeenCalled();
});
