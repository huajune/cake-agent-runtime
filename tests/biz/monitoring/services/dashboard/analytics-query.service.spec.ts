import { Test, TestingModule } from '@nestjs/testing';
import { AnalyticsMetricsService } from '@analytics/metrics/analytics-metrics.service';
import { AnalyticsTrendBuilderService } from '@analytics/trends/analytics-trend-builder.service';
import { ScenarioType } from '@enums/agent.enum';
import { AnalyticsQueryService } from '@biz/monitoring/services/dashboard/analytics-query.service';
import { MonitoringCacheService } from '@biz/monitoring/services/tracking/monitoring-cache.service';
import { MessageProcessingService } from '@biz/message/services/message-processing.service';
import { MonitoringRecordRepository } from '@biz/monitoring/repositories/record.repository';
import { MonitoringHourlyStatsRepository } from '@biz/monitoring/repositories/hourly-stats.repository';
import { MonitoringErrorLogRepository } from '@biz/monitoring/repositories/error-log.repository';
import { UserHostingService } from '@biz/user/services/user-hosting.service';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { MessageProcessor } from '@channels/gateway/runtime/message.processor';
import { addLocalDays, formatLocalMinute, getLocalDayStart } from '@infra/utils/date.util';

const buildRecord = (overrides = {}) => ({
  messageId: 'msg-1',
  chatId: 'chat-1',
  userId: 'user-1',
  userName: 'User One',
  status: 'success' as const,
  receivedAt: Date.now(),
  totalDuration: 5000,
  queueDuration: 500,
  scenario: ScenarioType.CANDIDATE_CONSULTATION,
  tools: [],
  ...overrides,
});

const buildErrorLog = (overrides = {}) => ({
  messageId: 'msg-err-1',
  timestamp: Date.now(),
  error: 'Some error',
  alertType: 'agent' as const,
  ...overrides,
});

describe('AnalyticsQueryService', () => {
  let service: AnalyticsQueryService;
  let messageProcessingService: jest.Mocked<MessageProcessingService>;
  let _monitoringRecordRepository: jest.Mocked<MonitoringRecordRepository>;
  let hourlyStatsRepository: jest.Mocked<MonitoringHourlyStatsRepository>;
  let _errorLogRepository: jest.Mocked<MonitoringErrorLogRepository>;
  let _userHostingService: jest.Mocked<UserHostingService>;
  let _cacheService: jest.Mocked<MonitoringCacheService>;
  let _messageTrackingService: jest.Mocked<MessageTrackingService>;
  let _messageProcessor: jest.Mocked<MessageProcessor>;

  const recordsByTimestampsMock = jest.fn();
  const messageStatsByTimestampsMock = jest.fn();

  const mockMessageProcessingService = {
    getRecordsByTimeRange: jest.fn(),
    getQueueDurationStats: jest.fn(),
    countProcessingRecordsSince: jest.fn(),
    getSuccessDurationsSince: jest.fn(),
    getRecordsByTimestamps: recordsByTimestampsMock,
    getMessageProcessingRecords: recordsByTimestampsMock,
    getMessageStatsByTimestamps: messageStatsByTimestampsMock,
    getMessageStats: messageStatsByTimestampsMock,
    getActiveUsers: jest.fn(),
    getDailyUserStats: jest.fn(),
  };

  const mockMonitoringRecordRepository = {
    getDashboardHourlyTrend: jest.fn(),
  };

  const mockHourlyStatsRepository = {
    getRecentHourlyStats: jest.fn(),
  };

  const mockErrorLogRepository = {
    getErrorLogsSince: jest.fn(),
    getRecentErrors: jest.fn(),
  };

  const mockUserHostingService = {
    getUserHostingStatus: jest.fn(),
    getPausedUserIdSet: jest.fn(),
    getActiveUsersByDateRange: jest.fn(),
    getDailyActivityStats: jest.fn(),
  };

  const mockCacheService = {
    getCounters: jest.fn(),
    resyncActiveRequests: jest.fn().mockResolvedValue(undefined),
  };

  const mockMessageTrackingService = {
    getActiveRequests: jest.fn().mockResolvedValue(0),
    getPeakActiveRequests: jest.fn().mockResolvedValue(0),
  };

  const mockMessageProcessor = {
    getQueueStatus: jest.fn().mockResolvedValue({
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
      paused: 0,
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsQueryService,
        {
          provide: MessageProcessingService,
          useValue: mockMessageProcessingService,
        },
        {
          provide: MonitoringRecordRepository,
          useValue: mockMonitoringRecordRepository,
        },
        {
          provide: MonitoringHourlyStatsRepository,
          useValue: mockHourlyStatsRepository,
        },
        {
          provide: MonitoringErrorLogRepository,
          useValue: mockErrorLogRepository,
        },
        {
          provide: UserHostingService,
          useValue: mockUserHostingService,
        },
        {
          provide: MonitoringCacheService,
          useValue: mockCacheService,
        },
        {
          provide: MessageTrackingService,
          useValue: mockMessageTrackingService,
        },
        {
          provide: MessageProcessor,
          useValue: mockMessageProcessor,
        },
        AnalyticsMetricsService,
        AnalyticsTrendBuilderService,
      ],
    }).compile();

    service = module.get<AnalyticsQueryService>(AnalyticsQueryService);
    messageProcessingService = module.get(MessageProcessingService);
    _monitoringRecordRepository = module.get(MonitoringRecordRepository);
    hourlyStatsRepository = module.get(MonitoringHourlyStatsRepository);
    _errorLogRepository = module.get(MonitoringErrorLogRepository);
    _userHostingService = module.get(UserHostingService);
    _cacheService = module.get(MonitoringCacheService);
    _messageTrackingService = module.get(MessageTrackingService);
    _messageProcessor = module.get(MessageProcessor);

    jest.clearAllMocks();

    // Setup defaults
    mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue([]);
    mockMessageProcessingService.countProcessingRecordsSince.mockResolvedValue(0);
    mockMessageProcessingService.getSuccessDurationsSince.mockResolvedValue([]);
    mockCacheService.resyncActiveRequests.mockResolvedValue(undefined);
    mockMessageProcessingService.getRecordsByTimestamps.mockResolvedValue({
      records: [],
      total: 0,
    });
    mockMessageProcessingService.getMessageStatsByTimestamps.mockResolvedValue({
      total: 0,
      success: 0,
      failed: 0,
      avgDuration: 0,
    });
    mockMessageProcessingService.getActiveUsers.mockResolvedValue([]);
    mockMessageProcessingService.getDailyUserStats.mockResolvedValue([]);
    mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([]);
    mockUserHostingService.getDailyActivityStats.mockResolvedValue([]);
    mockMonitoringRecordRepository.getDashboardHourlyTrend.mockResolvedValue([]);
    mockHourlyStatsRepository.getRecentHourlyStats.mockResolvedValue([]);
    mockErrorLogRepository.getErrorLogsSince.mockResolvedValue([]);
    mockErrorLogRepository.getRecentErrors.mockResolvedValue([]);
    mockCacheService.getCounters.mockResolvedValue({
      totalMessages: 0,
      totalSuccess: 0,
      totalFailure: 0,
      totalAiDuration: 0,
      totalSendDuration: 0,
      totalFallback: 0,
      totalFallbackSuccess: 0,
    });
    mockUserHostingService.getUserHostingStatus.mockResolvedValue({ isPaused: false });
    mockUserHostingService.getPausedUserIdSet.mockResolvedValue(new Set());
    mockMessageTrackingService.getActiveRequests.mockResolvedValue(0);
    mockMessageTrackingService.getPeakActiveRequests.mockResolvedValue(0);
    mockMessageProcessor.getQueueStatus.mockResolvedValue({
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
      paused: 0,
    });
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ========================================
  // getSystemMonitoringAsync
  // ========================================

  describe('getSystemMonitoringAsync', () => {
    it('should return queue metrics, alerts summary, and alert trend', async () => {
      const now = Date.now();
      const errorLogs = [
        buildErrorLog({ timestamp: now - 1000 }),
        buildErrorLog({ timestamp: now - 2000 }),
      ];

      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 2,
        avgQueueDuration: 750,
      });
      mockErrorLogRepository.getErrorLogsSince.mockResolvedValue(errorLogs);

      const result = await service.getSystemMonitoringAsync();

      expect(result).toHaveProperty('queue');
      expect(result).toHaveProperty('alertsSummary');
      expect(result).toHaveProperty('alertTrend');
      expect(result.queue.activeRequests).toBe(0);
      expect(result.alertsSummary.total).toBe(2);
    });

    it('should not pull message_processing_records detail rows', async () => {
      // 只需要一个均值，拉明细会因 jsonb 列 detoast 拖慢接口
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });

      await service.getSystemMonitoringAsync();

      expect(mockMessageProcessingService.getQueueDurationStats).toHaveBeenCalledTimes(1);
      expect(mockMessageProcessingService.getRecordsByTimeRange).not.toHaveBeenCalled();
    });

    it('should return empty data gracefully when the queue aggregate fails', async () => {
      // 仓储层吞掉错误并返回零值，接口应照常返回默认结构
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });

      const result = await service.getSystemMonitoringAsync();

      expect(result).toHaveProperty('queue');
      expect(result.queue.avgQueueDuration).toBe(0);
      expect(result.alertsSummary.total).toBeGreaterThanOrEqual(0);
    });

    it('should return queue with avgQueueDuration from the database aggregate', async () => {
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 2,
        avgQueueDuration: 500.4,
      });

      const result = await service.getSystemMonitoringAsync();

      expect(result.queue.avgQueueDuration).toBe(500);
    });

    it('should take activeRequests from the DB processing count, not the Redis counter', async () => {
      // Redis 计数器超时回收 / 进程重启漏减会漂到几百；DB 里仍为 processing 的行才是真值
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });
      mockMessageProcessingService.countProcessingRecordsSince.mockResolvedValue(4);
      mockMessageTrackingService.getActiveRequests.mockResolvedValue(410);

      const result = await service.getSystemMonitoringAsync();

      expect(result.queue.activeRequests).toBe(4);
      expect(mockMessageTrackingService.getActiveRequests).not.toHaveBeenCalled();
    });

    it('should only count processing rows received within the last 24 hours', async () => {
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });
      const now = Date.parse('2026-10-23T08:00:00Z');
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      try {
        await service.getSystemMonitoringAsync();

        const [sinceTime] = mockMessageProcessingService.countProcessingRecordsSince.mock.calls[0];
        expect(sinceTime).toBe(now - 24 * 60 * 60 * 1000);
      } finally {
        clock.mockRestore();
      }
    });

    it('should resync the Redis counter to the DB truth before reading the peak', async () => {
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });
      mockMessageProcessingService.countProcessingRecordsSince.mockResolvedValue(4);
      const callOrder: string[] = [];
      mockCacheService.resyncActiveRequests.mockImplementation(async () => {
        callOrder.push('resync');
      });
      mockMessageTrackingService.getPeakActiveRequests.mockImplementation(async () => {
        callOrder.push('peak');
        return 4;
      });

      const result = await service.getSystemMonitoringAsync();

      expect(mockCacheService.resyncActiveRequests).toHaveBeenCalledWith(4);
      expect(callOrder).toEqual(['resync', 'peak']);
      expect(result.queue.peakActiveRequests).toBe(4);
    });

    it('should report zero active requests when the DB count fails instead of falling back to Redis', async () => {
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });
      mockMessageProcessingService.countProcessingRecordsSince.mockRejectedValue(
        new Error('DB error'),
      );
      mockMessageTrackingService.getActiveRequests.mockResolvedValue(410);

      const result = await service.getSystemMonitoringAsync();

      expect(result.queue.activeRequests).toBe(0);
      expect(mockCacheService.resyncActiveRequests).toHaveBeenCalledWith(0);
    });

    it('should calculate alertsSummary correctly with timestamps', async () => {
      const now = Date.now();
      const errorLogs = [
        buildErrorLog({ timestamp: now - 30 * 60 * 1000 }), // 30 min ago (last hour)
        buildErrorLog({ timestamp: now - 2 * 60 * 60 * 1000 }), // 2h ago (last 24h but not last hour)
        buildErrorLog({ timestamp: now - 25 * 60 * 60 * 1000 }), // 25h ago (not in last 24h)
      ];
      mockMessageProcessingService.getQueueDurationStats.mockResolvedValue({
        sampleCount: 0,
        avgQueueDuration: 0,
      });
      mockErrorLogRepository.getErrorLogsSince.mockResolvedValue(errorLogs);

      const result = await service.getSystemMonitoringAsync();

      expect(result.alertsSummary.total).toBe(3);
      expect(result.alertsSummary.lastHour).toBe(1);
      expect(result.alertsSummary.last24Hours).toBe(2);
    });
  });

  // ========================================
  // getTrendsDataAsync
  // ========================================

  describe('getTrendsDataAsync', () => {
    it('should return daily trend, response trend, alert trend, and business trend', async () => {
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue([]);
      mockErrorLogRepository.getErrorLogsSince.mockResolvedValue([]);
      mockHourlyStatsRepository.getRecentHourlyStats.mockResolvedValue([]);

      const result = await service.getTrendsDataAsync('today');

      expect(result).toHaveProperty('dailyTrend');
      expect(result).toHaveProperty('responseTrend');
      expect(result).toHaveProperty('alertTrend');
      expect(result).toHaveProperty('businessTrend');
    });

    it('should return empty data gracefully when records fetch fails', async () => {
      // getRecordsByTimeRange private method swallows errors and returns []
      // so getTrendsDataAsync resolves with empty trend arrays
      mockMessageProcessingService.getRecordsByTimeRange.mockRejectedValue(new Error('DB error'));

      const result = await service.getTrendsDataAsync('today');

      expect(result).toHaveProperty('dailyTrend');
      expect(result).toHaveProperty('responseTrend');
      expect(result.responseTrend).toEqual([]);
      expect(result.businessTrend).toEqual([]);
    });

    it('should use 24 hourly stats for today range', async () => {
      await service.getTrendsDataAsync('today');

      expect(hourlyStatsRepository.getRecentHourlyStats).toHaveBeenCalledWith(24);
    });

    it('should use 168 hourly stats for week range', async () => {
      await service.getTrendsDataAsync('week');

      expect(hourlyStatsRepository.getRecentHourlyStats).toHaveBeenCalledWith(168);
    });

    it('should use 720 hourly stats for month range', async () => {
      await service.getTrendsDataAsync('month');

      expect(hourlyStatsRepository.getRecentHourlyStats).toHaveBeenCalledWith(720);
    });

    it('should use 1440 hourly stats for two-month range', async () => {
      await service.getTrendsDataAsync('twoMonths');

      expect(hourlyStatsRepository.getRecentHourlyStats).toHaveBeenCalledWith(1440);
    });

    it('should use 2160 hourly stats for three-month range', async () => {
      await service.getTrendsDataAsync('threeMonths');

      expect(hourlyStatsRepository.getRecentHourlyStats).toHaveBeenCalledWith(2160);
    });
  });

  // ========================================
  // getMetricsDataAsync
  // ========================================

  describe('getMetricsDataAsync', () => {
    it('should return metrics data with percentiles and slowest records', async () => {
      const records = [
        buildRecord({ totalDuration: 1000 }),
        buildRecord({ totalDuration: 5000 }),
        buildRecord({ totalDuration: 10000 }),
      ];
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records,
        total: records.length,
      });
      mockMessageProcessingService.getSuccessDurationsSince.mockResolvedValue([1000, 5000, 10000]);

      const result = await service.getMetricsDataAsync();

      expect(result).toHaveProperty('detailRecords');
      expect(result).toHaveProperty('globalCounters');
      expect(result).toHaveProperty('percentiles');
      expect(result).toHaveProperty('slowestRecords');
      expect(result).toHaveProperty('recentAlertCount');
      expect(result.percentiles.p50).toBeGreaterThan(0);
    });

    it('should compute percentiles over today success durations without a 60s cap', async () => {
      // 旧口径以 60s 封顶会丢掉四成真实成功回合，P95 卡在 ~57s；真实 P95 应能超过 60s
      const durations = [5000, 70000, 211000, 30000, 90000];
      mockMessageProcessingService.getSuccessDurationsSince.mockResolvedValue(durations);
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records: [buildRecord({ totalDuration: 5000 })],
        total: 1,
      });

      const result = await service.getMetricsDataAsync();

      expect(result.percentiles.p95).toBe(211000);
      expect(result.percentiles.p50).toBe(70000);
    });

    it('should fetch today success durations from local day start with a 1000 sample cap', async () => {
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records: [],
        total: 0,
      });

      await service.getMetricsDataAsync();

      const [sinceTime, limit] =
        mockMessageProcessingService.getSuccessDurationsSince.mock.calls[0];
      expect(sinceTime).toBe(getLocalDayStart().getTime());
      expect(limit).toBe(1000);
    });

    it('should not derive percentiles from the recent 50 detail rows', async () => {
      // 最近 50 行不分状态/时间；分位数只认今日成功回合
      mockMessageProcessingService.getSuccessDurationsSince.mockResolvedValue([]);
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records: [buildRecord({ totalDuration: 5000 }), buildRecord({ totalDuration: 9000 })],
        total: 2,
      });

      const result = await service.getMetricsDataAsync();

      expect(result.percentiles).toEqual({ p50: 0, p95: 0, p99: 0, p999: 0 });
      expect(result.slowestRecords).toHaveLength(2);
    });

    it('should return zero percentiles when the duration query fails', async () => {
      mockMessageProcessingService.getSuccessDurationsSince.mockRejectedValue(new Error('DB'));
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records: [buildRecord({ totalDuration: 5000 })],
        total: 1,
      });

      const result = await service.getMetricsDataAsync();

      expect(result.percentiles).toEqual({ p50: 0, p95: 0, p99: 0, p999: 0 });
      expect(result.slowestRecords).toHaveLength(1);
    });

    it('should limit slowestRecords to top 10', async () => {
      const records = Array.from({ length: 15 }, (_, i) =>
        buildRecord({ messageId: `msg-${i}`, totalDuration: (i + 1) * 1000 }),
      );
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records,
        total: records.length,
      });

      const result = await service.getMetricsDataAsync();

      expect(result.slowestRecords).toHaveLength(10);
    });

    it('should sort slowestRecords by totalDuration descending', async () => {
      const records = [
        buildRecord({ messageId: 'msg-1', totalDuration: 1000 }),
        buildRecord({ messageId: 'msg-2', totalDuration: 5000 }),
        buildRecord({ messageId: 'msg-3', totalDuration: 3000 }),
      ];
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records,
        total: records.length,
      });

      const result = await service.getMetricsDataAsync();

      expect(result.slowestRecords[0].messageId).toBe('msg-2');
      expect(result.slowestRecords[1].messageId).toBe('msg-3');
    });

    it('should return empty metrics on error', async () => {
      mockMessageProcessingService.getMessageProcessingRecords.mockRejectedValue(
        new Error('DB error'),
      );

      const result = await service.getMetricsDataAsync();

      expect(result.detailRecords).toEqual([]);
      expect(result.percentiles).toEqual({ p50: 0, p95: 0, p99: 0, p999: 0 });
      expect(result.recentAlertCount).toBe(0);
    });
  });

  // ========================================
  // getMessageStatsAsync
  // ========================================

  describe('getMessageStatsAsync', () => {
    it('should delegate to messageProcessingRepository.getMessageStats', async () => {
      const expected = { total: 100, success: 90, failed: 10, avgDuration: 5000 };
      mockMessageProcessingService.getMessageStatsByTimestamps.mockResolvedValue(expected);

      const result = await service.getMessageStatsAsync(1000, 2000);

      expect(result).toEqual(expected);
      expect(messageProcessingService.getMessageStatsByTimestamps).toHaveBeenCalledWith(1000, 2000);
    });
  });

  // ========================================
  // getTodayUsers
  // ========================================

  describe('getTodayUsers', () => {
    it('should return users from database on first call', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([
        {
          chatId: 'chat-1',
          odId: 'user-1',
          odName: 'User One',
          messageCount: 3,
          tokenUsage: 150,
          firstActiveAt: Date.now(),
          lastActiveAt: Date.now(),
        },
      ]);
      mockUserHostingService.getUserHostingStatus.mockResolvedValue({ isPaused: false });

      const result = await service.getTodayUsers();

      expect(result).toHaveLength(1);
      expect(result[0].chatId).toBe('chat-1');
      expect(result[0].isPaused).toBe(false);
    });

    it('should return in-memory cached users on second call', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([
        {
          chatId: 'chat-1',
          odId: 'user-1',
          odName: 'User One',
          messageCount: 3,
          tokenUsage: 150,
          firstActiveAt: Date.now(),
          lastActiveAt: Date.now(),
        },
      ]);
      mockUserHostingService.getUserHostingStatus.mockResolvedValue({ isPaused: false });

      await service.getTodayUsers();
      await service.getTodayUsers();

      expect(mockUserHostingService.getActiveUsersByDateRange).toHaveBeenCalledTimes(1);
    });

    it('should not cache empty user list', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([]);

      await service.getTodayUsers();
      await service.getTodayUsers();

      expect(mockUserHostingService.getActiveUsersByDateRange).toHaveBeenCalledTimes(2);
    });
  });

  // ========================================
  // getTodayUsersFromDatabase
  // ========================================

  describe('getTodayUsersFromDatabase', () => {
    it('should map database users to TodayUser format', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([
        {
          chatId: 'chat-1',
          odId: 'user-1',
          odName: 'User One',
          botUserId: 'bot-a',
          imBotId: 'im-bot-a',
          messageCount: 5,
          tokenUsage: 200,
          firstActiveAt: 1000,
          lastActiveAt: 2000,
        },
      ]);
      mockUserHostingService.getPausedUserIdSet.mockResolvedValue(new Set(['chat-1']));

      const result = await service.getTodayUsersFromDatabase();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        chatId: 'chat-1',
        odId: 'user-1',
        odName: 'User One',
        botUserId: 'bot-a',
        imBotId: 'im-bot-a',
        messageCount: 5,
        tokenUsage: 200,
        isPaused: true,
      });
      expect(mockUserHostingService.getPausedUserIdSet).toHaveBeenCalledTimes(1);
      expect(mockUserHostingService.getUserHostingStatus).not.toHaveBeenCalled();
    });

    it('should fallback to chatId for missing odId and odName', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([
        {
          chatId: 'chat-1',
          odId: undefined,
          odName: undefined,
          messageCount: 1,
          tokenUsage: 0,
          firstActiveAt: 1000,
          lastActiveAt: 2000,
        },
      ]);
      mockUserHostingService.getUserHostingStatus.mockResolvedValue({ isPaused: false });

      const result = await service.getTodayUsersFromDatabase();

      expect(result[0].odId).toBe('chat-1');
      expect(result[0].odName).toBe('chat-1');
    });
  });

  // ========================================
  // getSystemInfo
  // ========================================

  describe('getSystemInfo', () => {
    it('should return system info including status, memory, cpu, and platform', async () => {
      const result = await service.getSystemInfo();

      expect(result.status).toBe('healthy');
      expect(result).toHaveProperty('uptime');
      expect(result).toHaveProperty('memory');
      expect(result.memory).toHaveProperty('used');
      expect(result.memory).toHaveProperty('total');
      expect(result).toHaveProperty('cpu');
      expect(result).toHaveProperty('platform');
      expect(result).toHaveProperty('nodeVersion');
    });
  });

  // ========================================
  // getUsersByDate
  // ========================================

  describe('getUsersByDate', () => {
    it('should return users for a valid date string', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([
        {
          chatId: 'chat-1',
          odId: 'user-1',
          odName: 'User One',
          messageCount: 3,
          tokenUsage: 100,
          firstActiveAt: 1000,
          lastActiveAt: 2000,
        },
      ]);
      mockUserHostingService.getUserHostingStatus.mockResolvedValue({ isPaused: false });

      const result = await service.getUsersByDate('2026-03-11');

      expect(result).toHaveLength(1);
      expect(result[0].chatId).toBe('chat-1');
    });

    it('should return empty array for invalid date format', async () => {
      const result = await service.getUsersByDate('invalid-date');

      expect(result).toEqual([]);
      expect(mockUserHostingService.getActiveUsersByDateRange).not.toHaveBeenCalled();
    });

    it('should query the correct date range for given date', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([]);

      await service.getUsersByDate('2026-03-11');

      const [startDate, endDate] = mockUserHostingService.getActiveUsersByDateRange.mock.calls[0];

      expect(formatLocalMinute(startDate)).toBe('2026-03-11 00:00');
      expect(formatLocalMinute(endDate)).toBe('2026-03-11 23:59');
      expect(endDate.getTime() - startDate.getTime()).toBe(24 * 60 * 60 * 1000 - 1);
    });
  });

  // ========================================
  // getUsersByDays
  // ========================================

  describe('getUsersByDays', () => {
    it('should query the requested recent day window', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([]);

      await service.getUsersByDays(60);

      const [startDate, endDate] = mockUserHostingService.getActiveUsersByDateRange.mock.calls[0];

      expect(startDate.toISOString()).toBe(
        addLocalDays(getLocalDayStart(endDate), -59).toISOString(),
      );
    });

    it('should default to 30 days for invalid input', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([]);

      await service.getUsersByDays(Number.NaN);

      const [startDate, endDate] = mockUserHostingService.getActiveUsersByDateRange.mock.calls[0];

      expect(startDate.toISOString()).toBe(
        addLocalDays(getLocalDayStart(endDate), -29).toISOString(),
      );
    });
  });

  // ========================================
  // getUserTrend
  // ========================================

  describe('getUserTrend', () => {
    it('should return user trend data', async () => {
      mockUserHostingService.getDailyActivityStats.mockResolvedValue([
        { date: '2026-03-11', userCount: 10, messageCount: 50, tokenUsage: 1000 },
        { date: '2026-03-10', userCount: 8, messageCount: 40, tokenUsage: 800 },
      ]);

      const result = await service.getUserTrend();

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ date: '2026-03-11', userCount: 10, messageCount: 50 });
      expect(result[1]).toEqual({ date: '2026-03-10', userCount: 8, messageCount: 40 });
    });

    it('should query last 30 days by default', async () => {
      mockUserHostingService.getDailyActivityStats.mockResolvedValue([]);

      await service.getUserTrend();

      const [startDate, endDate] = (mockUserHostingService.getDailyActivityStats as jest.Mock).mock
        .calls[0];

      expect(startDate.toISOString()).toBe(
        addLocalDays(getLocalDayStart(endDate), -29).toISOString(),
      );
    });

    it('should query the requested trend window', async () => {
      mockUserHostingService.getDailyActivityStats.mockResolvedValue([]);

      await service.getUserTrend(90);

      const [startDate, endDate] = (mockUserHostingService.getDailyActivityStats as jest.Mock).mock
        .calls[0];

      expect(startDate.toISOString()).toBe(
        addLocalDays(getLocalDayStart(endDate), -89).toISOString(),
      );
    });

    it('should cap user trend queries at two years', async () => {
      mockUserHostingService.getDailyActivityStats.mockResolvedValue([]);

      await service.getUserTrend(999);

      const [startDate, endDate] = (mockUserHostingService.getDailyActivityStats as jest.Mock).mock
        .calls[0];

      expect(startDate.toISOString()).toBe(
        addLocalDays(getLocalDayStart(endDate), -729).toISOString(),
      );
    });
  });

  // ========================================
  // getRecentDetailRecords
  // ========================================

  describe('getRecentDetailRecords', () => {
    it('should return recent detail records with default limit', async () => {
      const records = [buildRecord(), buildRecord({ messageId: 'msg-2' })];
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records,
        total: records.length,
      });

      const result = await service.getRecentDetailRecords();

      expect(result).toHaveLength(2);
      // 只要这 50 行本身：关掉整表 count、用不含大 jsonb 的 summary 投影
      expect(messageProcessingService.getMessageProcessingRecords).toHaveBeenCalledWith({
        limit: 50,
        includeTotal: false,
        projection: 'summary',
      });
    });

    it('should respect custom limit parameter', async () => {
      mockMessageProcessingService.getMessageProcessingRecords.mockResolvedValue({
        records: [],
        total: 0,
      });

      await service.getRecentDetailRecords(20);

      expect(messageProcessingService.getMessageProcessingRecords).toHaveBeenCalledWith({
        limit: 20,
        includeTotal: false,
        projection: 'summary',
      });
    });

    it('should return empty array on error', async () => {
      mockMessageProcessingService.getMessageProcessingRecords.mockRejectedValue(
        new Error('DB error'),
      );

      const result = await service.getRecentDetailRecords();

      expect(result).toEqual([]);
    });
  });
});
