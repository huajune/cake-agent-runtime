import { randomUUID } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import {
  type InboundMessage,
  MessageSource,
  MessageType,
  ContactType,
} from '@channels/gateway/contracts/inbound-message';
import { VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';

export function drawFace(size = 96, variant = false) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = variant ? '#c7e8fc' : '#271e54';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = variant ? '#143643' : '#edb75d';
  ctx.beginPath();
  ctx.arc(size * 0.4, size * 0.44, size * 0.32, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f54556';
  ctx.fillRect(size * 0.57, size * 0.55, size * 0.37, size * 0.36);
  return canvas;
}
export const scope = {
  deviceId: 'test-device',
  corpId: 'test-corp',
  imBotId: 'test-bot',
  tenantId: 'test-tenant',
  connectionId: 'wecom-peashot-test',
};
export const grant = { ...scope, employeeUserId: 'employee' };
export const reg = {
  ...scope,
  type: 'device.register',
  version: 3,
  mode: 'observe',
  sessionId: randomUUID(),
};
export const turn = {
  corpId: scope.corpId,
  accountId: scope.imBotId,
  chatId: 'test-chat-A',
  inputIds: ['in3'],
};
export const client = 'test-external-A';
export const person = {
  external_userid: client,
  name: '小麦',
  avatar: 'https://example.test/avatar',
};
export const fromContact = ['隔离样例一', '隔离样例二', '隔离样例三'];
const rows = fromContact.map((content, n) => ({
  msgid: 'in' + (n + 1),
  msgtime: 100 + n,
  action: 'send',
  roomid: '',
  msgtype: 'text',
  from: n === 1 ? grant.employeeUserId : client,
  tolist: [n === 1 ? client : grant.employeeUserId],
  text: { content },
}));
export function sample() {
  const msg: InboundMessage = {
    connectionId: scope.connectionId,
    orgId: scope.corpId,
    imBotId: scope.imBotId,
    botId: 'local',
    token: 'private-token',
    chatId: turn.chatId,
    imContactId: 'test-contact-A',
    externalUserId: client,
    isSelf: false,
    messageId: 'in3',
    messageType: MessageType.TEXT,
    timestamp: '102',
    payload: { text: fromContact[2] },
    contactType: ContactType.PERSONAL_WECHAT,
    source: MessageSource.MOBILE_PUSH,
    [VERIFIED_HOSTING_ROUTE]: { connectionId: scope.connectionId },
  };
  const customer = {
    detail: { external_contact: { ...person }, follow_user: [{ userid: grant.employeeUserId }] },
    avatarBytes: drawFace().toBuffer('image/png'),
    avatarUrl: person.avatar,
  };
  const archive = structuredClone(rows);

  return {
    msg,
    customer,
    archive,
    reader: {
      customer: async () => customer,
      tail: async () => archive,
    },
  };
}
export function segment() {
  return {
    externalRequestId: randomUUID(),
    dispatchAttemptId: randomUUID(),
    index: 0,
    text: 'PeaShot 验证 A',
    dispatchUntil: new Date(Date.now() + 20000).toISOString(),
  };
}
