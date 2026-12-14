import { Test, TestingModule } from '@nestjs/testing';
import { BotService } from '@channels/adapters/wecom-stride/bot/bot.service';
import { HttpService } from '@infra/client-http/http.service';
import { ApiConfigService } from '@infra/config/api-config.service';
import { ConfigService } from '@nestjs/config';

describe('BotService', () => {
  let service: BotService;

  const mockHttpService = {
    get: jest.fn(),
  };

  const mockApiConfig = {
    endpoints: {
      bot: {
        list: jest.fn().mockReturnValue('https://api.example.com/bot/list'),
        groupBots: jest.fn().mockReturnValue('https://api.example.com/bot/getGroupBots'),
      },
    },
  };

  const mockConfigService = {
    get: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BotService,
        { provide: HttpService, useValue: mockHttpService },
        { provide: ApiConfigService, useValue: mockApiConfig },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<BotService>(BotService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('rejects missing credentials and malformed directories for center routing', async () => {
    mockConfigService.get.mockReturnValue(undefined);
    await expect(service.getConfiguredBotList(true)).rejects.toThrow('凭据未配置');
    mockConfigService.get.mockReturnValue('enterprise-token');
    for (const payload of [
      {},
      { errcode: 500, groups: [] },
      { errcode: 500, data: { groups: [] } },
      { groups: [{ id: 'g' }] },
      { groups: [{ bots: [{ wxid: 'bot' }] }] },
      { groups: [{ id: 'g', bots: [{}] }] },
      { groups: [{ id: 'g', bots: [{ wxid: 'bot' }, { wxid: 'bot' }] }] },
    ]) {
      mockHttpService.get.mockResolvedValue(payload);
      await expect(service.getConfiguredBotList(true)).rejects.toThrow('托管账号目录');
    }
    mockHttpService.get.mockResolvedValue({ errcode: 0, data: { groups: [] } });
    await expect(service.getConfiguredBotList(true)).resolves.toEqual([]);
    mockHttpService.get.mockResolvedValue({ groups: [{ id: 'g', bots: [{ wxid: 'bot' }] }] });
    await expect(service.getConfiguredBotList(true)).resolves.toEqual([
      expect.objectContaining({ groupId: 'g', wxid: 'bot' }),
    ]);
  });

  describe('getBotList', () => {
    it('should return bot list on success', async () => {
      const token = 'test-token';
      const mockResult = {
        data: [
          { id: 'bot-1', name: 'Bot 1' },
          { id: 'bot-2', name: 'Bot 2' },
        ],
        total: 2,
      };

      mockHttpService.get.mockResolvedValue(mockResult);

      const result = await service.getBotList(token);

      expect(mockApiConfig.endpoints.bot.list).toHaveBeenCalled();
      expect(mockHttpService.get).toHaveBeenCalledWith('https://api.example.com/bot/list', {
        token,
      });
      expect(result).toEqual(mockResult);
    });

    it('should pass the token as a query parameter', async () => {
      const token = 'my-specific-token';
      mockHttpService.get.mockResolvedValue({ data: [] });

      await service.getBotList(token);

      expect(mockHttpService.get).toHaveBeenCalledWith(expect.any(String), {
        token: 'my-specific-token',
      });
    });

    it('should throw error when httpService.get fails', async () => {
      const token = 'test-token';
      const error = new Error('Network error');

      mockHttpService.get.mockRejectedValue(error);

      await expect(service.getBotList(token)).rejects.toThrow('Network error');
    });

    it('should re-throw API errors without wrapping', async () => {
      const token = 'test-token';
      const apiError = new Error('Unauthorized');

      mockHttpService.get.mockRejectedValue(apiError);

      await expect(service.getBotList(token)).rejects.toBe(apiError);
    });

    it('should return empty data array when no bots exist', async () => {
      const token = 'test-token';
      const emptyResult = { data: [], total: 0 };

      mockHttpService.get.mockResolvedValue(emptyResult);

      const result = await service.getBotList(token);

      expect(result).toEqual(emptyResult);
    });
  });

  it('resolves rotating imBotId to stable wecomUserId from configured bots', async () => {
    mockConfigService.get.mockReturnValue('enterprise-token');
    mockHttpService.get.mockResolvedValue({
      groups: [
        {
          id: 'group-1',
          bots: [
            {
              wxid: 'wxid-rotating-1',
              wecomUserId: 'wecom-user-stable-1',
              corpId: 'corp-1',
            },
          ],
        },
      ],
    });

    await expect(service.resolveBotUserIdByImBotId('wxid-rotating-1')).resolves.toBe(
      'wecom-user-stable-1',
    );
    await expect(service.resolveCorpIdByImBotId('wxid-rotating-1')).resolves.toBe('corp-1');
    expect(mockHttpService.get).toHaveBeenCalledTimes(1);
  });

  it('keeps the healthy stable-user map when a refresh only returns corpId fields', async () => {
    mockConfigService.get.mockReturnValue('enterprise-token');
    mockHttpService.get
      .mockResolvedValueOnce({
        groups: [
          {
            bots: [
              {
                wxid: 'wxid-1',
                wecomUserId: 'wecom-user-stable-1',
                corpId: 'corp-old',
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        groups: [{ bots: [{ wxid: 'wxid-1', corpId: 'corp-new' }] }],
      });

    await expect(service.resolveBotUserIdByImBotId('wxid-1')).resolves.toBe('wecom-user-stable-1');
    (service as unknown as { corpMapExpireAt: number }).corpMapExpireAt = 0;

    await expect(service.resolveCorpIdByImBotId('wxid-1')).resolves.toBe('corp-new');
    await expect(service.resolveBotUserIdByImBotId('wxid-1')).resolves.toBe('wecom-user-stable-1');
    expect(mockHttpService.get).toHaveBeenCalledTimes(2);
  });

  it('keeps the healthy corp map when a refresh only returns stable-user fields', async () => {
    mockConfigService.get.mockReturnValue('enterprise-token');
    mockHttpService.get
      .mockResolvedValueOnce({
        groups: [
          {
            bots: [
              {
                wxid: 'wxid-1',
                wecomUserId: 'wecom-user-old',
                corpId: 'corp-1',
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        groups: [{ bots: [{ wxid: 'wxid-1', wecomUserId: 'wecom-user-new' }] }],
      });

    await expect(service.resolveCorpIdByImBotId('wxid-1')).resolves.toBe('corp-1');
    (service as unknown as { corpMapExpireAt: number }).corpMapExpireAt = 0;

    await expect(service.resolveBotUserIdByImBotId('wxid-1')).resolves.toBe('wecom-user-new');
    await expect(service.resolveCorpIdByImBotId('wxid-1')).resolves.toBe('corp-1');
    expect(mockHttpService.get).toHaveBeenCalledTimes(2);
  });
});
