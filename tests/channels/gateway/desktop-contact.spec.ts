import { createCanvas } from '@napi-rs/canvas';
import { DesktopContactSession } from '@channels/adapters/wecom-peashot/desktop-contact';
import { customerAvatar } from '@channels/adapters/wecom-peashot/avatar';
import { type InboundMessage, MessageType } from '@channels/gateway/contracts/inbound-message';
import { runForTenant } from '@infra/supabase/business-tenant';
import { VERIFIED_HOSTING_ROUTE, STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import {
  scope,
  grant,
  reg,
  turn,
  client,
  person,
  fromContact,
  sample,
  drawFace,
} from './desktop.fixture';

function setup() {
  const { msg, customer, archive } = sample();
  const reader = { customer: jest.fn(async () => customer), tail: jest.fn(async () => archive) };
  const session = new DesktopContactSession(grant, reg, reader);
  const resolve = (change: Partial<InboundMessage> = {}, source = turn) =>
    runForTenant(scope.tenantId, () => session.resolve(source, { ...msg, ...change }));
  return { session, msg, customer, archive, reader, resolve };
}
describe('PeaShot 企微当前会话交叉核验', () => {
  it('按当前回合和官方身份读取连续来信，不输出原始图片、链接和凭据', async () => {
    const { session, resolve, reader } = setup();
    expect(session.ready()).toEqual({
      ...scope,
      type: 'device.ready',
      version: 3,
      sessionId: reg.sessionId,
    });
    expect(await resolve()).toEqual({
      ...scope,
      chatId: turn.chatId,
      imContactId: 'test-contact-A',
      externalUserId: client,
      contactName: person.name,
      avatar: {
        algorithm: 'gradient-v1',
        rgb: [180, 118, 89],
        bits: '02a000280028000b001e40bc55f01750',
        contrast: 59,
      },
      recentMessages: fromContact.map((text, i) => ({ isSelf: i === 1, text })),
    });
    expect(reader.tail).toHaveBeenCalledWith(
      { ...grant, chatId: turn.chatId, imContactId: 'test-contact-A', externalUserId: client },
      5,
    );
    expect(reader.customer).toHaveBeenCalledTimes(1);
    await resolve();
    expect(reader.customer).toHaveBeenCalledTimes(2);
  });
  it('员工设置了客户备注时优先下发备注名，空白或缺失则回退客户昵称', async () => {
    const { customer, resolve } = setup();
    (customer.detail.follow_user[0] as { userid: string; remark?: string }).remark =
      '  张三-上海兼职  ';
    expect((await resolve()).contactName).toBe('张三-上海兼职');
    (customer.detail.follow_user[0] as { userid: string; remark?: string }).remark = '   ';
    expect((await resolve()).contactName).toBe(person.name);
  });
  it('存档原始消息 ID 保留斜杠、加号与等号', async () => {
    const { archive, resolve } = setup();
    const messageId = 'abc/+1=';
    archive[2].msgid = messageId;
    await expect(resolve({ messageId }, { ...turn, inputIds: [messageId] })).resolves.toMatchObject(
      { externalUserId: client },
    );
  });
  it('拒绝旧协议、错误设备授权、第三方来源与非只读模式', () => {
    const { reader } = setup();
    for (const edit of [
      { version: 2 },
      { mode: 'draft' },
      ...Object.keys(scope).map((k) => ({ [k]: 'other' })),
    ])
      expect(() => new DesktopContactSession(grant, { ...reg, ...edit }, reader)).toThrow();
    expect(
      () =>
        new DesktopContactSession(
          { ...grant, connectionId: STRIDE_PRIMARY_CONNECTION },
          { ...reg, connectionId: STRIDE_PRIMARY_CONNECTION },
          reader,
        ),
    ).toThrow();
  });
  it('缺失来源、错租户、会话或回合标识及群聊在查资料前停止', async () => {
    const { resolve, session, msg, reader } = setup();
    await expect(session.resolve(turn, msg)).rejects.toThrow();
    await expect(runForTenant('other', () => session.resolve(turn, msg))).rejects.toThrow();
    const invalid: Partial<InboundMessage>[] = [
      { [VERIFIED_HOSTING_ROUTE]: undefined },
      { [VERIFIED_HOSTING_ROUTE]: { connectionId: 'other' } },
      { connectionId: 'other' },
      { isSelf: undefined },
      { isSelf: true },
      { imContactId: undefined },
      { externalUserId: undefined },
      { chatId: 'other' },
      { imBotId: 'other' },
      { orgId: 'other' },
      { imRoomId: 'room' },
      { roomName: 'group' },
      { coworker: true },
      { messageType: MessageType.IMAGE },
      { messageId: 'old' },
      { payload: { text: 'quoted', quoteMessage: {} } },
    ];
    for (const edit of invalid)
      await expect(resolve(edit)).rejects.toThrow('desktop_identity_unverified');
    await expect(resolve({}, { ...turn, accountId: 'other' })).rejects.toThrow();
    expect(reader.customer).not.toHaveBeenCalled();
  });
  it('拒绝错客户、错员工、头像缺失或链接不符', async () => {
    for (const change of ['user', 'employee', 'empty', 'link', 'blank']) {
      const { customer, resolve } = setup();
      if (change === 'user') customer.detail.external_contact.external_userid = 'other';
      if (change === 'employee') customer.detail.follow_user = [];
      if (change === 'empty') customer.avatarBytes = Buffer.alloc(0);
      if (change === 'link') customer.avatarUrl = 'other';
      if (change === 'blank') customer.detail.external_contact.name = ' ';
      await expect(resolve()).rejects.toThrow('desktop_identity_unverified');
    }
  });
  it('单条、同文及相同的连续回复按位置对齐，不因存档回流重复追加', async () => {
    const { archive, resolve, session, msg } = setup();
    for (const row of archive) row.text.content = fromContact[2];
    expect((await resolve()).recentMessages).toHaveLength(3);
    archive.splice(0, 2);
    expect((await resolve()).recentMessages).toHaveLength(1);
    const read = () =>
      runForTenant(scope.tenantId, () => session.resolve(turn, msg, ['重复', '重复']));
    const expected = (await read()).recentMessages;
    expect(expected).toHaveLength(3);
    for (const msgid of ['out1', 'out2']) {
      archive.push({
        ...archive[0],
        msgid,
        from: grant.employeeUserId,
        tolist: [client],
        text: { content: '重复' },
      });
      expect((await read()).recentMessages).toEqual(expected);
    }
    archive[2].text.content = '人工接管';
    await expect(read()).rejects.toThrow();
  });
  it('不能跳过撤回、媒体、乱序、重复、错方向和已更新的消息', async () => {
    for (const change of [
      'media',
      'recall',
      'time',
      'dup',
      'room',
      'from',
      'to',
      'stale',
      'content',
      'self',
    ]) {
      const { archive, resolve } = setup();
      if (change === 'media') archive[1].msgtype = 'image';
      if (change === 'recall') archive[1].action = 'recall';
      if (change === 'time') archive[0].msgtime = 300;
      if (change === 'dup') archive[1].msgid = 'in3';
      if (change === 'room') archive[1].roomid = 'room';
      if (change === 'from') archive[1].from = 'other';
      if (change === 'to') archive[1].tolist = ['other'];
      if (change === 'stale') archive[2].msgid = 'in4';
      if (change === 'content') archive[2].text.content = 'other';
      if (change === 'self') {
        archive[2].from = grant.employeeUserId;
        archive[2].tolist = [client];
      }
      await expect(resolve()).rejects.toThrow('desktop_identity_unverified');
    }
  });
  it('关闭连接或等待期间切换身份不能产出目标', async () => {
    const a = setup(),
      b = setup();
    const promise = a.resolve();
    a.session.close();
    await expect(promise).rejects.toThrow();
    b.reader.tail.mockImplementationOnce(async () => {
      b.session.close();
      return b.archive;
    });
    await expect(b.resolve()).rejects.toThrow();
  });
  it('缩略图支持 PNG 和 JPEG，拒绝空白、过大和损坏的头像', async () => {
    const good = await customerAvatar(drawFace().toBuffer('image/jpeg'));
    expect(good.algorithm).toBe('gradient-v1');
    for (const bad of [
      Buffer.alloc(5),
      Buffer.alloc(3 * 1024 * 1024),
      createCanvas(80, 80).toBuffer('image/png'),
    ])
      await expect(customerAvatar(bad)).rejects.toThrow();
  });
});

it.each([
  ['image', MessageType.IMAGE, '[图片]'],
  ['voice', MessageType.VOICE, '[语音]'],
  ['file', MessageType.FILE, '[文件]'],
  ['location', MessageType.LOCATION, '[位置]'],
  ['emotion', MessageType.EMOTION, '[表情]'],
  ['weapp', MessageType.MINI_PROGRAM, '[小程序]'],
] as const)('连续末尾为 %s 时核验官方 ID、类型和方向，不跳行', async (kind, messageType, text) => {
  const { archive, resolve } = setup();
  Object.assign(archive[2], { msgtype: kind, text: undefined });
  const change = {
    messageType,
    payload: {},
    archive: {
      msgid: archive[2].msgid,
      seq: '3',
      historyOnly: false,
      corpId: grant.corpId,
      employeeUserId: grant.employeeUserId,
    },
  };
  const target = await resolve(change);
  expect(target.recentMessages.at(-1)).toEqual({ isSelf: false, kind, text });
  await expect(resolve()).rejects.toThrow('desktop_identity_unverified');
  await expect(
    resolve({ ...change, archive: { ...change.archive, msgid: 'stale' } }),
  ).rejects.toThrow('desktop_identity_unverified');
  Object.assign(archive[2], { msgtype: 'video' });
  await expect(resolve(change)).rejects.toThrow('desktop_identity_unverified');
});
