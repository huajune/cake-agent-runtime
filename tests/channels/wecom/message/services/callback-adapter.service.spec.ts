import { Test, TestingModule } from '@nestjs/testing';
import { HttpException } from '@nestjs/common';
import { MessageCallbackAdapterService } from '@channels/adapters/wecom-stride/ingress/callback-adapter.service';
import { GroupMessageCallbackInput } from '@channels/adapters/wecom-stride/ingress/message-callback.schema';
import { MessageSource, MessageType, ContactType } from '@enums/message-callback.enum';

describe('MessageCallbackAdapterService', () => {
  let service: MessageCallbackAdapterService;

  const validGroupCallback: GroupMessageCallbackInput = {
    messageId: 'grp-msg-123',
    chatId: 'chat-123',
    contactName: 'Alice',
    contactId: 'contact-id-123',
    payload: { text: 'Hello from group level!' },
    type: MessageType.TEXT,
    timestamp: 1700000000000,
    token: 'grp-token-abcdefgh',
    contactType: ContactType.PERSONAL_WECHAT,
    botId: 'bot-123',
    botWxid: 'wxid-bot-123',
    isSelf: false,
  };

  const validEnterpriseBody = {
    orgId: 'org-123',
    token: 'ent-token-123',
    botId: 'bot-123',
    imBotId: 'wxid-bot-123',
    chatId: 'chat-123',
    messageType: MessageType.TEXT,
    messageId: 'msg-123',
    timestamp: '1234567890',
    isSelf: false,
    source: MessageSource.MOBILE_PUSH,
    contactType: ContactType.PERSONAL_WECHAT,
    payload: { text: 'Hello enterprise!' },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [MessageCallbackAdapterService],
    }).compile();

    service = module.get<MessageCallbackAdapterService>(MessageCallbackAdapterService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('drops room system events before constructing a private message', () => {
    const result = service.normalizeCallback({
      ...validEnterpriseBody,
      messageType: MessageType.WECOM_SYSTEM,
      imRoomId: 'room-system',
      contactType: undefined,
      isSelf: undefined,
      payload: { subPayload: {}, wechatSystemPayloadType: 1 },
    });
    expect(result).toBeNull();
  });
  it.each([
    { coworker: true },
    { coworker: true, isSelf: undefined },
    { roomName: 'external' },
    { roomWecomChatId: 'room' },
    { imRoomId: 'room' },
    { isSelf: true, coworker: true, imRoomId: 'room' },
    { isSelf: true, coworker: true, roomWecomChatId: 'room' },
  ])('excludes non-customer conversation %j', (extra) => {
    expect(service.normalizeCallback({ ...validEnterpriseBody, ...extra })).toBeNull();
  });

  it('normalizes omitted isSelf on Stride customer inbound callbacks to false and preserves externalUserId', () => {
    const enterprise = service.normalizeCallback({
      ...validEnterpriseBody,
      isSelf: undefined,
      imContactId: 'customer-wxid-1',
      externalUserId: 'wm_customer_1',
    });
    expect(enterprise).toMatchObject({
      isSelf: false,
      externalUserId: 'wm_customer_1',
      source: MessageSource.MOBILE_PUSH,
    });

    const group = service.normalizeCallback({
      data: {
        ...validGroupCallback,
        isSelf: undefined,
        externalUserId: 'wm_customer_2',
      },
    });
    expect(group).toMatchObject({
      isSelf: false,
      externalUserId: 'wm_customer_2',
      source: MessageSource.MOBILE_PUSH,
    });
  });

  it.each([
    { label: 'sender matches bot', extra: { imContactId: validEnterpriseBody.imBotId } },
    { label: 'externalRequestId present', extra: { externalRequestId: 'cake_req_1' } },
    { label: 'outbound API source', extra: { source: MessageSource.API_SEND } },
  ])('keeps isSelf undefined when omitted on ambiguous callback ($label)', ({ extra }) => {
    const result = service.normalizeCallback({
      ...validEnterpriseBody,
      isSelf: undefined,
      externalUserId: 'wm_ambiguous',
      ...extra,
    });
    expect(result?.isSelf).toBeUndefined();
    expect(result?.externalUserId).toBeUndefined();
  });

  it('preserves self-sent single-chat callbacks even when Stride marks the employee sender as coworker=true', () => {
    const enterpriseSelf = service.normalizeCallback({
      ...validEnterpriseBody,
      isSelf: true,
      coworker: true,
      contactType: ContactType.ENTERPRISE_WECHAT,
      imContactId: validEnterpriseBody.imBotId,
      externalUserId: 'ZhuDongSheng',
      source: MessageSource.API_SEND,
      externalRequestId: 'cake_reply_1',
    });
    expect(enterpriseSelf).toMatchObject({
      isSelf: true,
      coworker: true,
      source: MessageSource.API_SEND,
      externalRequestId: 'cake_reply_1',
    });
    expect(enterpriseSelf?.externalUserId).toBeUndefined();

    const groupSelf = service.normalizeCallback({
      data: {
        ...validGroupCallback,
        isSelf: true,
        coworker: true,
        contactType: ContactType.ENTERPRISE_WECHAT,
        contactId: validGroupCallback.botWxid,
        externalUserId: 'ZhuDongSheng',
        source: MessageSource.MOBILE_PUSH,
      },
    });
    expect(groupSelf).toMatchObject({
      isSelf: true,
      coworker: true,
      source: MessageSource.MOBILE_PUSH,
    });
    expect(groupSelf?.externalUserId).toBeUndefined();
  });

  it.each([MessageType.TEXT, MessageType.ROOM_INVITE])(
    'still rejects missing contactType on message type %s',
    (messageType) => {
      expect(() =>
        service.normalizeCallback({
          ...validEnterpriseBody,
          messageType,
          imRoomId: 'room-system',
          contactType: undefined,
        }),
      ).toThrow(HttpException);
    },
  );

  describe('detectCallbackType', () => {
    it('should detect enterprise callback type', () => {
      const result = service.detectCallbackType(validEnterpriseBody);
      expect(result).toBe('enterprise');
    });

    it('should detect group callback type', () => {
      const groupWrapper = { data: validGroupCallback };
      const result = service.detectCallbackType(groupWrapper);
      expect(result).toBe('group');
    });

    it('should return unknown for unrecognized format', () => {
      const result = service.detectCallbackType({ someRandomField: 'value' });
      expect(result).toBe('unknown');
    });

    it('should detect enterprise when orgId and messageType are present', () => {
      const body = { orgId: 'org-123', messageType: 7 };
      expect(service.detectCallbackType(body)).toBe('enterprise');
    });

    it('should detect group when data.type and data.messageId are present', () => {
      const body = { data: { type: 7, messageId: 'msg-123' } };
      expect(service.detectCallbackType(body)).toBe('group');
    });
  });

  describe('convertGroupToEnterprise', () => {
    it('preserves a group API request and explicit source without remapping callback text type 7', () => {
      const result = service.normalizeCallback({
        data: {
          ...validGroupCallback,
          isSelf: true,
          source: MessageSource.API_SEND,
          externalRequestId: 'cake_frozen_request',
          type: 7,
          orgId: 'untrusted-corp',
          groupId: 'untrusted-group',
          _sourceInferred: true,
        },
      });
      expect(result).toMatchObject({
        orgId: 'group_callback_org',
        messageType: MessageType.TEXT,
        externalRequestId: 'cake_frozen_request',
        source: MessageSource.API_SEND,
        _sourceInferred: false,
        _apiType: 'group',
      });
      expect(result.groupId).toBeUndefined();
    });

    it('marks a missing group source as inferred but does not invent a request ID', () => {
      const result = service.normalizeCallback({ data: { ...validGroupCallback, isSelf: true } });
      expect(result.source).toBe(MessageSource.AGGREGATED_CHAT_MANUAL);
      expect(result._sourceInferred).toBe(true);
      expect(result.externalRequestId).toBeUndefined();
    });

    it('does not turn an explicitly manual group message into managed API evidence', () => {
      const result = service.normalizeCallback({
        data: {
          ...validGroupCallback,
          isSelf: true,
          source: MessageSource.AGGREGATED_CHAT_MANUAL,
          externalRequestId: 'cake_manual_claim',
          _sourceInferred: true,
        },
      });
      expect(result._sourceInferred).toBe(false);
    });

    it('should map group fields to enterprise fields correctly', () => {
      const result = service.convertGroupToEnterprise(validGroupCallback);

      expect(result.messageType).toBe(MessageType.TEXT);
      expect(result.imContactId).toBe('contact-id-123');
      expect(result.imBotId).toBe('wxid-bot-123');
      expect(result.messageId).toBe('grp-msg-123');
      expect(result.chatId).toBe('chat-123');
      expect(result.token).toBe('grp-token-abcdefgh');
      expect(result.botId).toBe('bot-123');
      expect(result.contactType).toBe(ContactType.PERSONAL_WECHAT);
    });

    it('should convert timestamp from number to string', () => {
      const result = service.convertGroupToEnterprise(validGroupCallback);
      expect(result.timestamp).toBe('1700000000000');
    });

    it('should set _apiType to group', () => {
      const result = service.convertGroupToEnterprise(validGroupCallback);
      expect(result._apiType).toBe('group');
    });

    it('should set orgId to group_callback_org placeholder', () => {
      const result = service.convertGroupToEnterprise(validGroupCallback);
      expect(result.orgId).toBe('group_callback_org');
    });

    it('should infer source as MOBILE_PUSH for user messages (isSelf=false)', () => {
      const result = service.convertGroupToEnterprise(validGroupCallback);
      expect(result.source).toBe(MessageSource.MOBILE_PUSH);
    });

    it('should infer source as AGGREGATED_CHAT_MANUAL for self messages (isSelf=true)', () => {
      const selfGroupCallback = { ...validGroupCallback, isSelf: true };
      const result = service.convertGroupToEnterprise(selfGroupCallback);
      expect(result.source).toBe(MessageSource.AGGREGATED_CHAT_MANUAL);
    });

    it('should map room fields for group chat messages', () => {
      const roomGroupCallback = {
        ...validGroupCallback,
        roomId: 'room-123',
        roomTopic: 'Team Chat',
        roomWecomChatId: 'wecom-chat-123',
      };

      const result = service.convertGroupToEnterprise(roomGroupCallback);

      expect(result.imRoomId).toBe('room-123');
      expect(result.roomName).toBe('Team Chat');
      expect(result.roomWecomChatId).toBe('wecom-chat-123');
    });

    it('should map botWeixin to botUserId', () => {
      const callbackWithBotWeixin = { ...validGroupCallback, botWeixin: 'bot-weixin-id' };
      const result = service.convertGroupToEnterprise(callbackWithBotWeixin);
      expect(result.botUserId).toBe('bot-weixin-id');
    });
  });

  describe('normalizeCallback', () => {
    it('should pass through enterprise callback with existing source', () => {
      const result = service.normalizeCallback(validEnterpriseBody);

      expect(result.orgId).toBe('org-123');
      expect(result.source).toBe(MessageSource.MOBILE_PUSH);
      expect(result._apiType).toBeUndefined();
    });

    it('should preserve externalRequestId from enterprise send callbacks', () => {
      const result = service.normalizeCallback({
        ...validEnterpriseBody,
        externalRequestId: 'batch-session-1',
      });

      expect(result.externalRequestId).toBe('batch-session-1');
    });

    it('should infer source for enterprise callback missing source field', () => {
      const bodyWithoutSource = {
        ...validEnterpriseBody,
        source: undefined,
      };

      const result = service.normalizeCallback(bodyWithoutSource);

      // isSelf=false → MOBILE_PUSH
      expect(result.source).toBe(MessageSource.MOBILE_PUSH);
    });

    it('should infer AGGREGATED_CHAT_MANUAL for enterprise callback with isSelf=true and no source', () => {
      const selfBodyWithoutSource = {
        ...validEnterpriseBody,
        source: undefined,
        isSelf: true,
      };

      const result = service.normalizeCallback(selfBodyWithoutSource);

      expect(result.source).toBe(MessageSource.AGGREGATED_CHAT_MANUAL);
    });

    it('should convert group callback to enterprise format', () => {
      const groupWrapper = { data: validGroupCallback };

      const result = service.normalizeCallback(groupWrapper);

      expect(result._apiType).toBe('group');
      expect(result.messageType).toBe(MessageType.TEXT);
    });

    it('should reject unknown callback format', () => {
      const unknownBody = { someField: 'value' };

      expect(() => service.normalizeCallback(unknownBody)).toThrow(HttpException);
    });

    it('should reject invalid enterprise callback payloads', () => {
      const invalidEnterpriseBody = {
        ...validEnterpriseBody,
        payload: 'not-an-object',
      };

      expect(() => service.normalizeCallback(invalidEnterpriseBody)).toThrow(HttpException);
    });

    it('should reject invalid group callback payloads', () => {
      const invalidGroupWrapper = {
        data: {
          ...validGroupCallback,
          timestamp: '1700000000000',
        },
      };

      expect(() => service.normalizeCallback(invalidGroupWrapper)).toThrow(HttpException);
    });
  });
});
