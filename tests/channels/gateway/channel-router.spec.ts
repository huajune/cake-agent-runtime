import { ReplyDeferredError } from '@biz/reply-execution/reply-execution.types';
import type {
  ChannelAdapter,
  ReplyRoute,
  TextCommand,
} from '@channels/gateway/contracts/channel-adapter';
import { ChannelRouter } from '@channels/gateway/routing/channel-router';

function adapter(connectionId: string) {
  return {
    connectionId,
    matchesRoute: jest.fn().mockReturnValue(true),
    resolveCredentials: jest.fn(),
    sendText: jest.fn().mockResolvedValue(undefined),
  } satisfies ChannelAdapter;
}

const command: TextCommand = {
  token: 'fixture',
  imBotId: 'account',
  chatId: 'chat',
  imContactId: 'candidate',
  imRoomId: '',
  text: '已审核的原文',
  externalRequestId: 'original-segment-id',
};

const legacy: ReplyRoute = { corpId: 'corp', accountId: 'account', primary: {} };

describe('ChannelRouter', () => {
  const original = adapter('old');
  const other = adapter('other');
  const router = new ChannelRouter([other, original], original.connectionId);
  beforeEach(() => jest.clearAllMocks());

  it('rejects duplicate registrations and a missing legacy connection at startup', () => {
    expect(() => new ChannelRouter([original, adapter('old')], 'old')).toThrow('duplicate');
    expect(() => new ChannelRouter([other], 'old')).toThrow('missing_legacy');
  });

  it('only routes inputs without a connection to the explicit legacy binding', async () => {
    expect(router.forRecovery(legacy)).toBe(original);
    await router.sendText(undefined, command);
    expect(original.sendText).toHaveBeenCalledWith(command);
    expect(other.sendText).not.toHaveBeenCalled();
  });

  it.each(['unknown', ''])(
    'blocks %j before dispatch or credential lookup',
    async (connectionId) => {
      await expect(router.sendText(connectionId, command)).rejects.toMatchObject({
        unknownResult: false,
        retryable: false,
      });
      expect(() => router.forRecovery({ ...legacy, primary: { connectionId } })).toThrow(
        ReplyDeferredError,
      );
      for (const entry of [original, other]) {
        expect(entry.sendText).not.toHaveBeenCalled();
        expect(entry.resolveCredentials).not.toHaveBeenCalled();
      }
    },
  );

  it('does not reroute an uncertain segment or rewrite its request id', async () => {
    const failure = new Error('outcome unknown');
    other.sendText.mockRejectedValueOnce(failure);
    await expect(router.sendText('other', command)).rejects.toBe(failure);
    expect(other.sendText).toHaveBeenCalledTimes(1);
    expect(other.sendText).toHaveBeenCalledWith(command);
    expect(original.sendText).not.toHaveBeenCalled();
  });

  it('validates the saved route without fetching credentials for an already accepted segment', () => {
    const route = { ...legacy, primary: { connectionId: 'other' } };
    expect(router.forRecovery(route)).toBe(other);
    expect(other.resolveCredentials).not.toHaveBeenCalled();
    other.matchesRoute.mockReturnValueOnce(false);
    expect(() => router.forRecovery(route)).toThrow(ReplyDeferredError);
  });
});

it.each(['enterprise', 'group'] as const)('业务地址永不替代 %s 原生发送地址', async (api) => {
  const stride = adapter('stride-primary');
  const route = new ChannelRouter([stride], stride.connectionId);
  const business = { ...command, chatId: 'wc_002', imContactId: 'wx_002', _apiType: api };
  const target = { imBotId: 'platform-B', imContactId: 'SU666', chatId: 'SC888' };
  await route.sendText(undefined, { ...business, strideTarget: target });
  expect(stride.sendText).toHaveBeenCalledWith(expect.objectContaining(target));
  expect(business.chatId).toBe('wc_002');
  await expect(
    route.sendText(undefined, { ...business, strideTarget: { imBotId: 'platform-B' } }),
  ).rejects.toThrow('stride_address_unverified');
  expect(stride.sendText).toHaveBeenCalledTimes(1);
});
