import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';

describe('ActionPermitService', () => {
  const input = {
    chatId: 'chat-b',
    action: 'reply' as const,
    botImId: 'bot-b',
    groupId: 'group',
    candidateIds: ['candidate'],
  };
  const hosting = { getChatPause: jest.fn() };
  const config = { getAiReplyEnabled: jest.fn(), getAgentReplyConfig: jest.fn() };
  const account = {
    imBotId: 'bot-b',
    corpId: 'org',
    groupId: 'group',
    employeeUserId: 'user',
    tenantId: 'henan',
    channel: 'wecom-stride',
    strideVerified: true,
    revision: 1,
    strideRevision: 123,
    hostingEnabled: true,
  };
  const directory = { read: jest.fn() };
  const blacklist = { matchBlacklisted: jest.fn() };
  const bots = { getConfiguredBotList: jest.fn() };
  let service: ActionPermitService;
  const createService = () =>
    new ActionPermitService(
      hosting as never,
      config as never,
      blacklist as never,
      bots as never,
      directory as never,
    );
  beforeEach(() => {
    jest.resetAllMocks();
    service = createService();
    directory.read.mockResolvedValue({ accounts: [account], corps: [] });
    hosting.getChatPause.mockResolvedValue({ paused: false });
    config.getAiReplyEnabled.mockResolvedValue(true);
    config.getAgentReplyConfig.mockResolvedValue({ reengagementEnabled: true });
    account.hostingEnabled = true;
    blacklist.matchBlacklisted.mockResolvedValue(null);
    bots.getConfiguredBotList.mockResolvedValue([
      { wxid: 'bot-b', groupId: 'group', corpId: 'org', wecomUserId: 'user' },
    ]);
  });
  it('isolates handoff by chat while sharing the person blacklist', async () => {
    hosting.getChatPause.mockImplementation(async (chatId: string) => ({
      paused: chatId === 'chat-a',
    }));
    expect(await service.evaluate(input)).toEqual({ allowed: true });
    expect(hosting.getChatPause).toHaveBeenCalledWith('chat-b');
    expect(hosting.getChatPause).not.toHaveBeenCalledWith('candidate');
    blacklist.matchBlacklisted.mockResolvedValue({ target_id: 'candidate' });
    expect(await service.evaluate(input)).toMatchObject({
      allowed: false,
      reason: 'candidate_blacklisted',
    });
  });
  it('returns pause expiry and preserves permanent pause', async () => {
    hosting.getChatPause.mockResolvedValue({ paused: true, expiresAt: 123 });
    expect(await service.evaluate(input)).toEqual({
      allowed: false,
      reason: 'hosting_paused',
      pauseExpiresAt: 123,
    });
    hosting.getChatPause.mockResolvedValue({ paused: true, expiresAt: null });
    expect(await service.evaluate(input)).toMatchObject({ pauseExpiresAt: null });
  });
  it('keeps proactive reminders enabled for a blocked group', async () => {
    account.hostingEnabled = false;
    expect(await service.evaluate(input)).toMatchObject({ reason: 'group_blacklisted' });
    expect(await service.evaluate({ ...input, action: 'tool' })).toMatchObject({
      reason: 'group_blacklisted',
    });
    expect(await service.evaluate({ ...input, action: 'proactive' })).toEqual({ allowed: true });
  });
  it('checks each action global switch without coupling proactive to reply switch', async () => {
    config.getAiReplyEnabled.mockResolvedValue(false);
    expect(await service.evaluate(input)).toMatchObject({ reason: 'global_disabled' });
    expect(await service.evaluate({ ...input, action: 'proactive' })).toEqual({ allowed: true });
    config.getAgentReplyConfig.mockResolvedValue({ reengagementEnabled: false });
    expect(await service.evaluate({ ...input, action: 'proactive' })).toMatchObject({
      reason: 'global_disabled',
    });
  });
  it('fails closed for removed accounts and unavailable permission sources', async () => {
    bots.getConfiguredBotList.mockResolvedValue([]);
    expect(await service.evaluate(input)).toMatchObject({ reason: 'receiving_bot_not_hosted' });
    service = createService();
    bots.getConfiguredBotList.mockRejectedValue(new Error('unavailable'));
    expect(await service.evaluate(input)).toMatchObject({ reason: 'permit_unavailable' });
  });
  it('四项实时读在首个等待前启动，按暂停、黑名单、全局和账号次序裁决', async () => {
    hosting.getChatPause.mockResolvedValueOnce({ paused: true, expiresAt: 17 });
    blacklist.matchBlacklisted.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    config.getAiReplyEnabled.mockResolvedValue(false);
    directory.read.mockResolvedValue({ accounts: [], corps: [] });
    const pending = service.evaluate(input);
    for (const read of [
      hosting.getChatPause,
      blacklist.matchBlacklisted,
      config.getAiReplyEnabled,
      directory.read,
    ])
      expect(read).toHaveBeenCalledTimes(1);
    expect(await pending).toEqual({ allowed: false, reason: 'hosting_paused', pauseExpiresAt: 17 });
    expect(await service.evaluate(input)).toMatchObject({ reason: 'candidate_blacklisted' });
    expect(await service.evaluate(input)).toMatchObject({ reason: 'global_disabled' });
    config.getAiReplyEnabled.mockResolvedValue(true);
    expect(await service.evaluate(input)).toMatchObject({ reason: 'receiving_bot_not_hosted' });
    expect(directory.read).toHaveBeenCalledTimes(4);
    expect(await service.evaluate({ ...input, botImId: ' ' })).toMatchObject({
      reason: 'receiving_bot_not_hosted',
    });
    expect(directory.read).toHaveBeenCalledTimes(4);
  });
  it('任一读取失败均拒绝许可，包括其他检查已有拒绝结果时', async () => {
    for (const read of [
      hosting.getChatPause,
      blacklist.matchBlacklisted,
      config.getAiReplyEnabled,
      directory.read,
    ]) {
      blacklist.matchBlacklisted.mockResolvedValue(true);
      read.mockRejectedValueOnce(new Error('offline'));
      expect(await service.evaluate(input)).toEqual({
        allowed: false,
        reason: 'permit_unavailable',
      });
    }
  });
  it('coalesces roster reads but rechecks other gates and refreshes after TTL', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(10000);
    try {
      await Promise.all([service.evaluate(input), service.evaluate(input)]);
      await service.evaluate(input);
      expect(bots.getConfiguredBotList).toHaveBeenCalledTimes(1);
      expect(blacklist.matchBlacklisted).toHaveBeenCalledTimes(3);
      now.mockReturnValue(15001);
      bots.getConfiguredBotList.mockRejectedValue(new Error('offline'));
      expect(await service.evaluate(input)).toMatchObject({ reason: 'permit_unavailable' });
      bots.getConfiguredBotList.mockResolvedValue([]);
      expect(await service.evaluate(input)).toMatchObject({ reason: 'receiving_bot_not_hosted' });
    } finally {
      now.mockRestore();
    }
  });
  it('preserves pause priority over concurrent blacklist checks', async () => {
    hosting.getChatPause.mockResolvedValue({ paused: true, expiresAt: null });
    blacklist.matchBlacklisted.mockResolvedValue({ target_id: 'candidate' });
    expect(await service.evaluate(input)).toMatchObject({ reason: 'hosting_paused' });
    expect(blacklist.matchBlacklisted).toHaveBeenCalledTimes(1);
  });
});
