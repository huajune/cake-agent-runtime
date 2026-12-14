import { BotGroupResolverService } from '@biz/ops-events/services/bot-group-resolver.service';
import type { BotService } from '@channels/adapters/wecom-stride/bot/bot.service';

describe('BotGroupResolverService', () => {
  const service = new BotGroupResolverService();

  it('resolves CongLing sync alias to 宇航组', () => {
    expect(service.resolve('prod-sync:CongLingKaiShiDeXianShiShiJie')).toEqual({
      managerName: 'CongLingKaiShiDeXianShiShiJie',
      groupName: '宇航组',
    });
    expect(service.resolve('CongLingKaiShiDeXianShiShiJie')).toEqual({
      managerName: 'CongLingKaiShiDeXianShiShiJie',
      groupName: '宇航组',
    });
  });

  it('keeps the CongLing alias on LiYuHang cake agent id', () => {
    expect(service.resolveAgentId('prod-sync:CongLingKaiShiDeXianShiShiJie')).toBe(
      'LiYuHang-cake-1',
    );
  });

  it('resolves bare numeric prod ids', () => {
    expect(service.resolve('1688855171908166')).toEqual({
      managerName: 'LiYuHang',
      groupName: '宇航组',
    });
    expect(service.resolve('1688855468965879')).toEqual({
      managerName: 'XinYuQi',
      groupName: '瑜琦组',
    });
    expect(service.resolve('1688857954985709')).toEqual({
      managerName: 'JiangYiFeng',
      groupName: '一锋组',
    });
    expect(service.resolveAgentId('1688857954985709')).toBe('JiangYiFeng-cake-1');
    expect(service.resolve('1688856098846503')).toEqual({
      managerName: 'LiYuHang',
      groupName: '小祝组',
    });
    expect(service.resolveAgentId('1688856098846503')).toBe('LiYuHang-cake-2');
  });

  it('strips prod-sync: prefix on numeric ids before lookup', () => {
    // 同步前缀版本应与裸 id 解析到同一小组（归一化生效）。
    expect(service.resolve('prod-sync:1688855171908166')).toEqual({
      managerName: 'LiYuHang',
      groupName: '宇航组',
    });
    expect(service.resolveAgentId('prod-sync:1688855171908166')).toBe('LiYuHang-cake-1');
    expect(service.resolve('prod-sync:1688856098846503')).toEqual({
      managerName: 'LiYuHang',
      groupName: '小祝组',
    });
    expect(service.resolveAgentId('prod-sync:1688856098846503')).toBe('LiYuHang-cake-2');
  });

  it.each(['guoxiaoyang', '1688854747775509', '1688857592548257'])(
    'leaves retired bot %s unassigned when Stride is offline',
    (key) => {
      for (const id of [key, `prod-sync:${key}`]) {
        expect(service.resolve(id)).toBeNull();
        expect(service.resolveAgentId(id)).toBeNull();
      }
    },
  );

  it('excludes retired groups from the offline group filter', () => {
    expect(service.listBotKeysByGroups(['盼盼组', '晓阳组'])).toEqual([]);
  });

  it('returns null for unmapped / synthetic bots', () => {
    expect(service.resolve('unknown-bot')).toBeNull();
    expect(service.resolve('agent-test-bot')).toBeNull();
    expect(service.resolve('1688855753660960')).toBeNull(); // 兜底表无、且未注入 Stride
    expect(service.resolve(null)).toBeNull();
    expect(service.resolve('')).toBeNull();
  });

  it('prefers the dynamic Stride mapping, indexed by both wxid and wecomUserId', async () => {
    const fakeBotService = {
      getConfiguredBotList: jest.fn(async () => [
        { wxid: '9999999999', wecomUserId: 'newbot', name: '新人', groupName: '新组' },
      ]),
    } as unknown as BotService;
    const dynamic = new BotGroupResolverService(fakeBotService);

    await dynamic.warmUp();
    const expected = { managerName: '新人', groupName: '新组' };
    expect(dynamic.resolve('9999999999')).toEqual(expected); // 数字形态 wxid
    expect(dynamic.resolve('newbot')).toEqual(expected); // 名字形态 wecomUserId
    expect(dynamic.resolve('prod-sync:newbot')).toEqual(expected); // 同步前缀归一化
    // 动态表里没有的 bot 仍回退兜底表（不破坏既有解析）。
    expect(dynamic.resolve('1688855171908166')).toEqual({
      managerName: 'LiYuHang',
      groupName: '宇航组',
    });
  });

  describe('listBotKeysByGroups', () => {
    it('maps group names to every bot key of that group from the fallback table', () => {
      const keys = service.listBotKeysByGroups(['琪琪组', '小祝组']);

      expect(keys.sort()).toEqual(['1688854363869800', '1688855974513959', '1688856098846503']);
    });

    it('returns an empty list for unknown or blank groups', () => {
      expect(service.listBotKeysByGroups(['不存在的组'])).toEqual([]);
      expect(service.listBotKeysByGroups([' ', ''])).toEqual([]);
      expect(service.listBotKeysByGroups([])).toEqual([]);
    });

    it('prefers the dynamic Stride mapping (both wxid and wecomUserId keys) and keeps fallback-only bots', async () => {
      const fakeBotService = {
        getConfiguredBotList: jest.fn(async () => [
          { wxid: '9999999999', wecomUserId: 'newbot', name: '新人', groupName: '新组' },
          // 同一 bot 在 Stride 上改了组：动态表覆盖兜底表里的 琪琪组
          { wxid: '1688855974513959', wecomUserId: 'gaoyaqi', name: '高', groupName: '新组' },
        ]),
      } as unknown as BotService;
      const dynamic = new BotGroupResolverService(fakeBotService);
      await dynamic.warmUp();

      expect(dynamic.listBotKeysByGroups(['新组'])).toEqual(
        expect.arrayContaining(['9999999999', 'newbot', '1688855974513959', 'gaoyaqi']),
      );
      // 被动态表改组的 bot 不再算 琪琪组；动态表没有的 小祝组 仍从兜底表给出
      expect(dynamic.listBotKeysByGroups(['琪琪组'])).toEqual([]);
      expect(dynamic.listBotKeysByGroups(['小祝组'])).toHaveLength(2);
    });
  });
});
