import { Test, TestingModule } from '@nestjs/testing';
import { AnalyticsMetricsService } from '@analytics/metrics/analytics-metrics.service';
import { AnalyticsTrendBuilderService } from '@analytics/trends/analytics-trend-builder.service';
import { ScenarioType } from '@enums/agent.enum';
import { AnalyticsDashboardService } from '@biz/monitoring/services/dashboard/analytics-dashboard.service';
import { MonitoringCacheService } from '@biz/monitoring/services/tracking/monitoring-cache.service';
import { MessageProcessingService } from '@biz/message/services/message-processing.service';
import { DailyOpsReportService } from '@biz/ops-events/services/daily-ops-report.service';
import { ConfigService } from '@nestjs/config';
import { MonitoringDailyStatsRepository } from '@biz/monitoring/repositories/daily-stats.repository';
import { MonitoringHourlyStatsRepository } from '@biz/monitoring/repositories/hourly-stats.repository';
import { MonitoringErrorLogRepository } from '@biz/monitoring/repositories/error-log.repository';
import { MonitoringRecordRepository } from '@biz/monitoring/repositories/record.repository';
import { UserHostingService } from '@biz/user/services/user-hosting.service';
import { DailyStatsAggregatorService } from '@biz/monitoring/services/projections/daily-stats-aggregator.service';
import { HourlyStatsAggregatorService } from '@biz/monitoring/services/projections/hourly-stats-aggregator.service';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { MessageProcessor } from '@channels/gateway/runtime/message.processor';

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
  toolCalls: [{ toolName: 'tool-a', args: {} }],
  isFallback: false,
  ...overrides,
});

const defaultOverview = {
  totalMessages: 0,
  successCount: 0,
  failureCount: 0,
  successRate: 0,
  avgDuration: 0,
  activeUsers: 0,
  activeChats: 0,
  totalTokenUsage: 0,
};

const defaultFallback = {
  totalCount: 0,
  successCount: 0,
  successRate: 0,
  affectedUsers: 0,
};

const buildHourlyStatsRow = (overrides = {}) => ({
  hour: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  messageCount: 0,
  successCount: 0,
  failureCount: 0,
  timeoutCount: 0,
  successRate: 0,
  avgDuration: 0,
  minDuration: 0,
  maxDuration: 0,
  p50Duration: 0,
  p95Duration: 0,
  p99Duration: 0,
  avgQueueDuration: 0,
  avgPrepDuration: 0,
  avgAiDuration: 0,
  avgSendDuration: 0,
  activeUsers: 0,
  activeChats: 0,
  totalTokenUsage: 0,
  fallbackCount: 0,
  fallbackSuccessCount: 0,
  errorTypeStats: {},
  scenarioStats: {},
  toolStats: {},
  ...overrides,
});

describe('AnalyticsDashboardService', () => {
  let service: AnalyticsDashboardService;
  let _messageProcessingService: jest.Mocked<MessageProcessingService>;
  let _dailyStatsRepository: jest.Mocked<MonitoringDailyStatsRepository>;
  let _hourlyStatsRepository: jest.Mocked<MonitoringHourlyStatsRepository>;
  let _errorLogRepository: jest.Mocked<MonitoringErrorLogRepository>;
  let _userHostingService: jest.Mocked<UserHostingService>;
  let _cacheService: jest.Mocked<MonitoringCacheService>;
  let monitoringRepository: jest.Mocked<MonitoringRecordRepository>;
  let dailyStatsAggregator: jest.Mocked<DailyStatsAggregatorService>;
  let hourlyStatsAggregator: jest.Mocked<HourlyStatsAggregatorService>;
  let _messageTrackingService: jest.Mocked<MessageTrackingService>;
  let _messageProcessor: jest.Mocked<MessageProcessor>;

  const mockMessageProcessingService = {
    getRecordsByTimeRange: jest.fn(),
    getRecordsByTimestamps: jest.fn(),
    getBusinessTrendRecordsByTimeRange: jest.fn(),
    getActiveUsers: jest.fn(),
  };

  const mockHourlyStatsRepository = {
    getRecentHourlyStats: jest.fn(),
    getLatestHourlyStat: jest.fn(),
  };

  const mockDailyStatsRepository = {
    getLatestDailyStat: jest.fn(),
    getEarliestStatDate: jest.fn(),
  };

  const mockErrorLogRepository = {
    getErrorLogsSince: jest.fn(),
  };

  const mockUserHostingService = {
    getUserHostingStatus: jest.fn(),
    getPausedUserIdSet: jest.fn(),
    getActiveUsersByDateRange: jest.fn(),
    getActiveChatIdsByGroups: jest.fn(),
    countActiveUsersByDateRange: jest.fn(),
    getDailyActivityStats: jest.fn(),
  };

  const mockCacheService = {
    getCounters: jest.fn(),
  };

  const mockMonitoringRecordRepository = {
    getDashboardOverviewStats: jest.fn(),
    getDashboardFallbackStats: jest.fn(),
    getDashboardDailyTrend: jest.fn(),
    getDashboardMinuteTrend: jest.fn(),
    getDashboardHourlyTrend: jest.fn(),
    getDashboardBusinessTrend: jest.fn(),
    getDashboardToolStats: jest.fn(),
    getEarliestRecordDate: jest.fn(),
  };

  // 默认 getEarliestReportDate→null：daily_ops_report 尚无覆盖时预约数返回 0。
  // 预热 cron 读 READ_ONLY_PREVIEW / DASHBOARD_PREWARM_ENABLED 两个开关：测试默认「非预览 + 预热开」
  const mockConfigService = {
    get: jest.fn((key: string, fallback?: string) =>
      key === 'DASHBOARD_PREWARM_ENABLED' ? 'true' : (fallback ?? 'false'),
    ),
  };

  const mockDailyOpsReportService = {
    getEarliestReportDate: jest.fn().mockResolvedValue(null),
    sumByDateRange: jest.fn(),
    sumBookingSuccessByDateRange: jest.fn(),
  };

  const mockHourlyStatsAggregator = {
    getOverviewFromHourly: jest.fn(),
    getFallbackFromHourly: jest.fn(),
    getDailyTrendFromHourly: jest.fn(),
    getHourlyTrendFromHourly: jest.fn(),
    mergeOverviewStats: jest.fn(),
    mergeFallbackStats: jest.fn(),
  };

  const mockDailyStatsAggregator = {
    getDailyTrendFromDaily: jest.fn(),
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
        AnalyticsDashboardService,
        {
          provide: MessageProcessingService,
          useValue: mockMessageProcessingService,
        },
        {
          provide: MonitoringDailyStatsRepository,
          useValue: mockDailyStatsRepository,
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
          provide: MonitoringRecordRepository,
          useValue: mockMonitoringRecordRepository,
        },
        {
          provide: DailyStatsAggregatorService,
          useValue: mockDailyStatsAggregator,
        },
        {
          provide: HourlyStatsAggregatorService,
          useValue: mockHourlyStatsAggregator,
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
        {
          provide: DailyOpsReportService,
          useValue: mockDailyOpsReportService,
        },
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
      ],
    }).compile();

    service = module.get<AnalyticsDashboardService>(AnalyticsDashboardService);
    _messageProcessingService = module.get(MessageProcessingService);
    _dailyStatsRepository = module.get(MonitoringDailyStatsRepository);
    _hourlyStatsRepository = module.get(MonitoringHourlyStatsRepository);
    _errorLogRepository = module.get(MonitoringErrorLogRepository);
    _userHostingService = module.get(UserHostingService);
    _cacheService = module.get(MonitoringCacheService);
    monitoringRepository = module.get(MonitoringRecordRepository);
    dailyStatsAggregator = module.get(DailyStatsAggregatorService);
    hourlyStatsAggregator = module.get(HourlyStatsAggregatorService);
    _messageTrackingService = module.get(MessageTrackingService);
    _messageProcessor = module.get(MessageProcessor);

    jest.clearAllMocks();

    // Setup defaults
    mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue([]);
    mockMessageProcessingService.getRecordsByTimestamps.mockResolvedValue({
      records: [],
      total: 0,
    });
    mockMessageProcessingService.getBusinessTrendRecordsByTimeRange.mockResolvedValue([]);
    mockMessageProcessingService.getActiveUsers.mockResolvedValue([]);
    mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([]);
    mockUserHostingService.getActiveChatIdsByGroups.mockResolvedValue(new Set());
    mockUserHostingService.countActiveUsersByDateRange.mockResolvedValue(0);
    mockUserHostingService.getDailyActivityStats.mockResolvedValue([]);
    mockUserHostingService.getPausedUserIdSet.mockResolvedValue(new Set());
    // 默认 daily_ops_report 不覆盖任何范围 → 预约数走 bookingService（clearAllMocks 不重置实现，需显式复位）
    mockDailyOpsReportService.getEarliestReportDate.mockResolvedValue(null);
    mockDailyOpsReportService.sumByDateRange.mockResolvedValue(undefined as never);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: yesterday });
    // 默认覆盖起点未知 → 按全覆盖处理（fail-open）
    mockDailyStatsRepository.getEarliestStatDate.mockResolvedValue(null);
    mockMonitoringRecordRepository.getEarliestRecordDate.mockResolvedValue(null);
    mockHourlyStatsRepository.getRecentHourlyStats.mockResolvedValue([buildHourlyStatsRow()]);
    mockHourlyStatsRepository.getLatestHourlyStat.mockResolvedValue(buildHourlyStatsRow());
    mockErrorLogRepository.getErrorLogsSince.mockResolvedValue([]);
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
    mockDailyStatsAggregator.getDailyTrendFromDaily.mockResolvedValue([]);
    mockHourlyStatsAggregator.getOverviewFromHourly.mockResolvedValue(defaultOverview);
    mockHourlyStatsAggregator.getFallbackFromHourly.mockResolvedValue(defaultFallback);
    mockHourlyStatsAggregator.getDailyTrendFromHourly.mockResolvedValue([]);
    mockHourlyStatsAggregator.getHourlyTrendFromHourly.mockResolvedValue([]);
    mockHourlyStatsAggregator.mergeOverviewStats.mockReturnValue(defaultOverview);
    mockHourlyStatsAggregator.mergeFallbackStats.mockReturnValue(defaultFallback);
    mockMonitoringRecordRepository.getDashboardOverviewStats.mockResolvedValue(defaultOverview);
    mockMonitoringRecordRepository.getDashboardFallbackStats.mockResolvedValue(defaultFallback);
    mockMonitoringRecordRepository.getDashboardDailyTrend.mockResolvedValue([]);
    mockMonitoringRecordRepository.getDashboardMinuteTrend.mockResolvedValue([]);
    mockMonitoringRecordRepository.getDashboardHourlyTrend.mockResolvedValue([]);
    mockMonitoringRecordRepository.getDashboardBusinessTrend.mockResolvedValue([]);
    mockMonitoringRecordRepository.getDashboardToolStats.mockResolvedValue([]);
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
  // getDashboardDataAsync
  // ========================================

  describe('getDashboardDataAsync', () => {
    it('should return complete dashboard data structure', async () => {
      const result = await service.getDashboardDataAsync('today');

      expect(result).toHaveProperty('timeRange', 'today');
      expect(result).toHaveProperty('overview');
      expect(result).toHaveProperty('overviewDelta');
      expect(result).toHaveProperty('fallback');
      expect(result).toHaveProperty('fallbackDelta');
      expect(result).toHaveProperty('business');
      expect(result).toHaveProperty('businessDelta');
      expect(result).toHaveProperty('usage');
      expect(result).toHaveProperty('manualIntervention');
      expect(result).toHaveProperty('queue');
      expect(result).toHaveProperty('alertsSummary');
      expect(result).toHaveProperty('trends');
      expect(result).toHaveProperty('responseTrend');
      expect(result).toHaveProperty('alertTrend');
      expect(result).toHaveProperty('businessTrend');
      expect(result).toHaveProperty('todayUsers');
      expect(result).toHaveProperty('recentMessages');
      expect(result).toHaveProperty('recentErrors');
      expect(result).toHaveProperty('realtime');
    });

    it('should include activeRequests from messageTrackingService in realtime', async () => {
      mockMessageTrackingService.getActiveRequests.mockResolvedValue(5);

      const result = await service.getDashboardDataAsync('today');

      expect(result.realtime.activeRequests).toBe(5);
    });

    it('should calculate overview from current records', async () => {
      const records = [
        buildRecord({ status: 'success', totalDuration: 4000 }),
        buildRecord({
          messageId: 'msg-2',
          chatId: 'chat-2',
          status: 'success',
          totalDuration: 6000,
        }),
        buildRecord({
          messageId: 'msg-3',
          chatId: 'chat-3',
          status: 'failure',
          totalDuration: 2000,
        }),
      ];
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue(records);

      const result = await service.getDashboardDataAsync('today');

      expect(result.overview.totalMessages).toBe(3);
      expect(result.overview.successCount).toBe(2);
      expect(result.overview.failureCount).toBe(1);
      expect(result.overview.successRate).toBeCloseTo(66.67, 1);
      expect(result.overview.avgDuration).toBeCloseTo(4000, 0);
      expect(result.overview.activeChats).toBe(3);
    });

    it('should calculate fallback stats correctly', async () => {
      const records = [
        buildRecord({ isFallback: true, fallbackSuccess: true, userId: 'user-1' }),
        buildRecord({
          messageId: 'msg-2',
          isFallback: true,
          fallbackSuccess: false,
          userId: 'user-2',
        }),
        buildRecord({ messageId: 'msg-3', isFallback: false }),
      ];
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue(records);

      const result = await service.getDashboardDataAsync('today');

      expect(result.fallback.totalCount).toBe(2);
      expect(result.fallback.successCount).toBe(1);
      expect(result.fallback.successRate).toBe(50);
      expect(result.fallback.affectedUsers).toBe(2);
    });

    it('should calculate manual intervention stats from current records', async () => {
      const records = [
        buildRecord({
          toolCalls: [
            { toolName: 'request_handoff', args: {} },
            { toolName: 'raise_risk_alert', args: {} },
          ],
        }),
        buildRecord({
          messageId: 'msg-2',
          toolCalls: [
            { toolName: 'duliday_job_list', args: {} },
            { toolName: 'request_handoff', args: {} },
          ],
        }),
      ];
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue(records);

      const result = await service.getDashboardDataAsync('today');

      expect(result.manualIntervention).toEqual({
        totalCount: 3,
        handoffCount: 2,
        riskAlertCount: 1,
      });
    });

    it('should build tool usage metrics from records', async () => {
      const records = [
        buildRecord({
          toolCalls: [
            { toolName: 'booking', args: {} },
            { toolName: 'search', args: {} },
          ],
        }),
        buildRecord({
          messageId: 'msg-2',
          toolCalls: [{ toolName: 'booking', args: {} }],
        }),
        buildRecord({ messageId: 'msg-3', toolCalls: [] }),
      ];
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue(records);

      const result = await service.getDashboardDataAsync('today');

      expect(result.usage.tools).toHaveLength(2);
      expect(result.usage.tools[0].name).toBe('booking');
      expect(result.usage.tools[0].total).toBe(2);
    });

    it('should build scenario usage metrics from records', async () => {
      const records = [
        buildRecord({ scenario: ScenarioType.CANDIDATE_CONSULTATION }),
        buildRecord({ messageId: 'msg-2', scenario: ScenarioType.CANDIDATE_CONSULTATION }),
        buildRecord({ messageId: 'msg-3', scenario: undefined }),
      ];
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue(records);

      const result = await service.getDashboardDataAsync('today');

      const consulting = result.usage.scenarios.find(
        (s) => s.name === ScenarioType.CANDIDATE_CONSULTATION,
      );
      expect(consulting!.total).toBe(2);
    });

    it('should fetch todayUsers only for today range', async () => {
      mockUserHostingService.getActiveUsersByDateRange.mockResolvedValue([
        {
          chatId: 'chat-1',
          odId: 'user-1',
          odName: 'User One',
          messageCount: 3,
          tokenUsage: 100,
          firstActiveAt: Date.now(),
          lastActiveAt: Date.now(),
        },
      ]);

      const resultToday = await service.getDashboardDataAsync('today');
      expect(resultToday.todayUsers).toHaveLength(1);

      jest.clearAllMocks();
      mockMessageProcessingService.getRecordsByTimeRange.mockResolvedValue([]);
      mockMessageProcessingService.getRecordsByTimestamps.mockResolvedValue({
        records: [],
        total: 0,
      });
      mockErrorLogRepository.getErrorLogsSince.mockResolvedValue([]);
      mockCacheService.getCounters.mockResolvedValue({
        totalMessages: 0,
        totalSuccess: 0,
        totalFailure: 0,
        totalAiDuration: 0,
        totalSendDuration: 0,
        totalFallback: 0,
        totalFallbackSuccess: 0,
      });
      mockHourlyStatsRepository.getLatestHourlyStat.mockResolvedValue(null);

      const resultWeek = await service.getDashboardDataAsync('week');
      expect(resultWeek.todayUsers).toHaveLength(0);
    });

    it('should return empty dashboard data on error', async () => {
      mockMessageProcessingService.getRecordsByTimeRange.mockRejectedValue(new Error('DB error'));

      const result = await service.getDashboardDataAsync('today');

      expect(result.overview.totalMessages).toBe(0);
      expect(result.overview.successRate).toBe(0);
      expect(result.usage.tools).toEqual([]);
      expect(result.todayUsers).toEqual([]);
    });

    it('should calculate overviewDelta as percent change from previous period', async () => {
      // Current period: 100 messages
      // Previous period: 50 messages
      // Delta = 100%
      mockMessageProcessingService.getRecordsByTimeRange
        .mockResolvedValueOnce(
          Array.from({ length: 100 }, (_, i) => buildRecord({ messageId: `msg-${i}` })),
        )
        .mockResolvedValueOnce(
          Array.from({ length: 50 }, (_, i) => buildRecord({ messageId: `prev-${i}` })),
        );

      const result = await service.getDashboardDataAsync('week');

      expect(result.overviewDelta.totalMessages).toBe(100);
    });
  });

  // ========================================
  // getDashboardOverviewAsync
  // ========================================

  describe('getDashboardOverviewAsync', () => {
    it('should return overview data structure for today range', async () => {
      const result = await service.getDashboardOverviewAsync('today');

      expect(result).toHaveProperty('timeRange', 'today');
      expect(result).toHaveProperty('overview');
      expect(result).toHaveProperty('overviewDelta');
      expect(result).toHaveProperty('tokenTrend');
      expect(result).toHaveProperty('businessTrend');
      expect(result).toHaveProperty('responseTrend');
      expect(result).toHaveProperty('business');
      expect(result).toHaveProperty('businessDelta');
      expect(result).toHaveProperty('fallback');
      expect(result).toHaveProperty('fallbackDelta');
      expect(result).toHaveProperty('manualIntervention');
    });

    it('should always use raw overview and fallback queries for exact range-level counts', async () => {
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 20,
          successCount: 18,
          failureCount: 2,
          successRate: 90,
          avgDuration: 3200,
          activeUsers: 7,
          activeChats: 5,
          totalTokenUsage: 2000,
        })
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 10,
          successCount: 8,
          failureCount: 2,
          successRate: 80,
          avgDuration: 4000,
          activeUsers: 4,
          activeChats: 3,
          totalTokenUsage: 1000,
        })
        .mockResolvedValueOnce({
          ...defaultOverview,
          activeUsers: 7,
        });
      mockMonitoringRecordRepository.getDashboardFallbackStats
        .mockResolvedValueOnce({
          ...defaultFallback,
          totalCount: 4,
          successCount: 3,
          successRate: 75,
          affectedUsers: 2,
        })
        .mockResolvedValueOnce(defaultFallback);

      const result = await service.getDashboardOverviewAsync('today');

      expect(monitoringRepository.getDashboardOverviewStats).toHaveBeenCalledTimes(3);
      expect(monitoringRepository.getDashboardFallbackStats).toHaveBeenCalledTimes(2);
      expect(result.overview.activeUsers).toBe(7);
      expect(result.fallback.affectedUsers).toBe(2);
    });

    it('should include manual intervention trigger stats from handoff and risk tools', async () => {
      mockMonitoringRecordRepository.getDashboardToolStats.mockResolvedValue([
        { toolName: 'request_handoff', useCount: 3 },
        { toolName: 'raise_risk_alert', useCount: 2 },
        { toolName: 'duliday_job_list', useCount: 10 },
      ]);

      const result = await service.getDashboardOverviewAsync('today');

      expect(result.manualIntervention).toEqual({
        totalCount: 5,
        handoffCount: 3,
        riskAlertCount: 2,
      });
    });

    it('should fall back to raw hourly trend when hourly projection is stale for today', async () => {
      mockHourlyStatsRepository.getLatestHourlyStat.mockResolvedValue(
        buildHourlyStatsRow({
          hour: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        }),
      );

      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 12,
          successCount: 10,
          failureCount: 2,
          successRate: 83.33,
          activeUsers: 4,
          activeChats: 3,
        })
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 6,
          successCount: 5,
          failureCount: 1,
          successRate: 83.33,
          activeUsers: 2,
          activeChats: 2,
        });

      mockMonitoringRecordRepository.getDashboardFallbackStats
        .mockResolvedValueOnce({
          ...defaultFallback,
          totalCount: 3,
          successCount: 2,
          successRate: 66.67,
          affectedUsers: 2,
        })
        .mockResolvedValueOnce(defaultFallback);

      const result = await service.getDashboardOverviewAsync('today');

      expect(hourlyStatsAggregator.getHourlyTrendFromHourly).not.toHaveBeenCalled();
      expect(monitoringRepository.getDashboardHourlyTrend).toHaveBeenCalledTimes(1);
      expect(result.overview.totalMessages).toBe(12);
      expect(result.fallback.totalCount).toBe(3);
    });

    it('should fall back to raw daily trend when daily projection is stale for week', async () => {
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: '2026-04-01' });
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 42,
          successCount: 40,
          failureCount: 2,
          successRate: 95.24,
          activeUsers: 8,
          activeChats: 6,
        })
        .mockResolvedValueOnce(defaultOverview);

      mockMonitoringRecordRepository.getDashboardDailyTrend.mockResolvedValueOnce([
        {
          date: '2026-04-13',
          messageCount: 42,
          successCount: 40,
          avgDuration: 3500,
          tokenUsage: 5000,
          uniqueUsers: 8,
        },
      ]);

      const result = await service.getDashboardOverviewAsync('week');

      expect(dailyStatsAggregator.getDailyTrendFromDaily).not.toHaveBeenCalled();
      expect(monitoringRepository.getDashboardDailyTrend).toHaveBeenCalledTimes(1);
      expect(result.overview.totalMessages).toBe(42);
      expect(result.responseTrend[0]).toMatchObject({
        minute: '2026-04-13',
        messageCount: 42,
        successRate: 95.24,
      });
    });

    it('should calculate overviewDelta as percent change', async () => {
      const currentOverview = {
        ...defaultOverview,
        totalMessages: 200,
        successRate: 90,
        avgDuration: 5000,
        activeUsers: 20,
      };
      const previousOverview = {
        ...defaultOverview,
        totalMessages: 100,
        successRate: 80,
        avgDuration: 4000,
        activeUsers: 10,
      };

      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce(currentOverview)
        .mockResolvedValueOnce(previousOverview);

      const result = await service.getDashboardOverviewAsync('today');

      expect(result.overviewDelta.totalMessages).toBe(100); // 100% increase
      expect(result.overviewDelta.successRate).toBe(10); // 90 - 80 = 10 percentage points
    });

    it('should not expose the retired dailyTrend field', async () => {
      mockDailyStatsAggregator.getDailyTrendFromDaily.mockResolvedValue([
        {
          date: '2026-03-11',
          messageCount: 100,
          successCount: 90,
          avgDuration: 5000,
          tokenUsage: 3000,
          uniqueUsers: 20,
        },
      ]);

      const result = await service.getDashboardOverviewAsync('today');

      expect(result).not.toHaveProperty('dailyTrend');
      expect(result.responseTrend).toBeDefined();
    });

    it('should format response trend from minute trend for today', async () => {
      mockMonitoringRecordRepository.getDashboardMinuteTrend.mockResolvedValue([
        { minute: '2026-03-11 10:00', avgDuration: 4000, messageCount: 10, successCount: 9 },
      ]);

      const result = await service.getDashboardOverviewAsync('today');

      expect(result.responseTrend).toHaveLength(1);
      expect(result.responseTrend[0]).toMatchObject({
        minute: '2026-03-11 10:00',
        avgDuration: 4000,
        messageCount: 10,
        successRate: 90,
      });
    });

    it('should format response trend from daily projection for week range', async () => {
      // 固定到周三正午，确保近 7 天窗口跨过今天之前的完整日期，
      // 进而让 currentPeriodDaily 必走 merge 分支去查 getDailyTrendFromDaily。
      jest.useFakeTimers().setSystemTime(new Date('2026-05-13T12:00:00+08:00'));
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: '2026-05-12' });
      try {
        mockDailyStatsAggregator.getDailyTrendFromDaily.mockResolvedValueOnce([
          { date: '2026-03-11', avgDuration: 5000, messageCount: 50, successCount: 45 },
        ]); // current period

        const result = await service.getDashboardOverviewAsync('week');

        expect(result.responseTrend).toHaveLength(1);
        expect(result.responseTrend[0].minute).toBe('2026-03-11');
        expect(result.responseTrend[0].successRate).toBe(90);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should recover week trend points from raw daily trend when projection returns empty', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-05-11T08:30:00Z'));
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: '2026-05-10' });
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 7,
          successCount: 6,
          failureCount: 1,
          successRate: 85.71,
          avgDuration: 4200,
          activeUsers: 3,
          activeChats: 3,
          totalTokenUsage: 1200,
        })
        .mockResolvedValueOnce(defaultOverview);
      mockMonitoringRecordRepository.getDashboardDailyTrend
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            date: '2026-05-11',
            messageCount: 7,
            successCount: 6,
            avgDuration: 4200,
            tokenUsage: 1200,
            uniqueUsers: 3,
          },
        ]);

      try {
        const result = await service.getDashboardOverviewAsync('week');

        expect(monitoringRepository.getDashboardDailyTrend).toHaveBeenCalledTimes(2);
        expect(result.responseTrend).toEqual([
          {
            minute: '2026-05-11',
            avgDuration: 4200,
            messageCount: 7,
            successRate: 85.71,
          },
        ]);
        expect(result.tokenTrend).toEqual([
          {
            time: '2026-05-11',
            tokenUsage: 1200,
            messageCount: 7,
          },
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should synthesize week trend points only when raw trend recovery is also empty', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-05-11T08:30:00Z'));
      // 日聚合断更（stale）→ 概览走原始记录、趋势走原始 RPC，二者独立来源，
      // 才可能出现「概览有数但趋势为空」从而触发单点合成（A2 后 fresh 路径概览与趋势同源，不会分叉）。
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue(null);
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          totalMessages: 7,
          successCount: 6,
          failureCount: 1,
          successRate: 85.71,
          avgDuration: 4200,
          activeUsers: 3,
          activeChats: 3,
          totalTokenUsage: 1200,
        })
        .mockResolvedValueOnce(defaultOverview);
      // 预约走 daily_ops_report，但业务趋势查询为空时，触发业务汇总非 0 的单点合成。
      mockDailyOpsReportService.getEarliestReportDate.mockResolvedValue('2026-01-01');
      mockDailyOpsReportService.sumByDateRange.mockResolvedValue({
        friendsAdded: 0,
        openingSent: 0,
        breakIce: 0,
        candidateMessage: 0,
        agentReply: 0,
        jobRecommend: 0,
        precheckPass: 0,
        bookingSuccess: 2,
        bookingFail: 0,
        groupInvite: 0,
        handoff: 0,
        interviewPass: 0,
        rowCount: 1,
      });
      mockDailyOpsReportService.sumBookingSuccessByDateRange.mockResolvedValue([]);

      try {
        const result = await service.getDashboardOverviewAsync('week');

        expect(result.responseTrend).toEqual([
          {
            minute: '2026-05-11',
            avgDuration: 4200,
            messageCount: 7,
            successRate: 85.71,
          },
        ]);
        expect(result.tokenTrend).toEqual([
          {
            time: '2026-05-11',
            tokenUsage: 1200,
            messageCount: 7,
          },
        ]);
        expect(result.businessTrend).toEqual([
          {
            minute: '2026-05-11',
            consultations: 3,
            bookingAttempts: 2,
            successfulBookings: 2,
            conversionRate: 66.67,
            bookingSuccessRate: 100,
          },
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should calculate fallbackDelta correctly', async () => {
      const currentFallback = {
        totalCount: 10,
        successCount: 8,
        successRate: 80,
        affectedUsers: 5,
      };
      const previousFallback = {
        totalCount: 5,
        successCount: 4,
        successRate: 80,
        affectedUsers: 3,
      };

      mockMonitoringRecordRepository.getDashboardFallbackStats
        .mockResolvedValueOnce(currentFallback)
        .mockResolvedValueOnce(previousFallback);

      const result = await service.getDashboardOverviewAsync('today');

      expect(result.fallbackDelta.totalCount).toBe(100); // 10 vs 5 = 100% increase
      expect(result.fallbackDelta.successRate).toBe(0); // 80 - 80 = 0
    });

    it('should include business metrics from overview stats', async () => {
      mockMessageProcessingService.getRecordsByTimestamps.mockResolvedValue({
        records: [
          buildRecord({ userId: 'user-1' }),
          buildRecord({ messageId: 'msg-2', userId: 'user-2' }),
        ],
        total: 2,
      });
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          activeUsers: 2,
        })
        .mockResolvedValueOnce(defaultOverview);
      mockDailyOpsReportService.getEarliestReportDate.mockResolvedValue('2026-04-27');
      mockDailyOpsReportService.sumByDateRange.mockResolvedValue({
        friendsAdded: 0,
        openingSent: 0,
        breakIce: 0,
        candidateMessage: 0,
        agentReply: 0,
        jobRecommend: 0,
        precheckPass: 0,
        bookingSuccess: 3,
        bookingFail: 0,
        groupInvite: 0,
        handoff: 0,
        interviewPass: 0,
        rowCount: 1,
      });

      const result = await service.getDashboardOverviewAsync('today');

      expect(result.business.consultations.total).toBe(2);
      expect(result.business.bookings.attempts).toBe(3);
      expect(result.business.bookings.successful).toBe(3);
      expect(result.business.bookings.successRate).toBe(100);
    });

    it('clamps range start to daily ops coverage instead of zeroing covered days (仍不回填老表缺口)', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-04T10:00:00+08:00'));
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: '2026-06-03' });
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          activeUsers: 10,
        })
        .mockResolvedValueOnce(defaultOverview);
      mockUserHostingService.countActiveUsersByDateRange
        .mockResolvedValueOnce(10)
        .mockResolvedValueOnce(0);
      mockDailyOpsReportService.getEarliestReportDate.mockResolvedValue('2026-04-27');
      mockDailyOpsReportService.sumByDateRange.mockResolvedValue({
        friendsAdded: 0,
        openingSent: 0,
        breakIce: 0,
        candidateMessage: 0,
        agentReply: 0,
        jobRecommend: 0,
        precheckPass: 0,
        bookingSuccess: 115,
        bookingFail: 0,
        groupInvite: 0,
        handoff: 0,
        interviewPass: 0,
        rowCount: 69,
      });

      try {
        const result = await service.getDashboardOverviewAsync('twoMonths');

        // 起点早于投影最早日期（2026-04-27）→ 裁剪到 earliest 再聚合：
        // 只统计有覆盖的日期（不回填老表缺口），但绝不能把有数据的日期一起归零。
        expect(mockDailyOpsReportService.sumByDateRange).toHaveBeenCalledWith(
          '2026-04-27',
          expect.any(String),
        );
        expect(result.business.bookings.successful).toBe(115);
        expect(result.business.bookings.attempts).toBe(115);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should build non-today business trend from user_activity and daily ops aggregates', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-05-27T11:00:00+08:00'));
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: '2026-05-26' });
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          activeUsers: 999,
        })
        .mockResolvedValueOnce(defaultOverview);
      mockUserHostingService.countActiveUsersByDateRange
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(0);
      mockUserHostingService.getDailyActivityStats.mockResolvedValue([
        { date: '2026-05-21', userCount: 10, messageCount: 30, tokenUsage: 3000 },
      ]);
      mockDailyOpsReportService.getEarliestReportDate.mockResolvedValue('2026-05-01');
      mockDailyOpsReportService.sumByDateRange.mockResolvedValue({
        friendsAdded: 0,
        openingSent: 0,
        breakIce: 0,
        candidateMessage: 0,
        agentReply: 0,
        jobRecommend: 0,
        precheckPass: 0,
        bookingSuccess: 2,
        bookingFail: 0,
        groupInvite: 0,
        handoff: 0,
        interviewPass: 0,
        rowCount: 1,
      });
      mockDailyOpsReportService.sumBookingSuccessByDateRange.mockResolvedValue([
        { date: '2026-05-21', bookingSuccess: 2 },
      ]);

      try {
        const result = await service.getDashboardOverviewAsync('week');

        expect(monitoringRepository.getDashboardBusinessTrend).not.toHaveBeenCalled();
        expect(mockUserHostingService.getActiveUsersByDateRange).not.toHaveBeenCalled();
        expect(mockUserHostingService.countActiveUsersByDateRange).toHaveBeenCalledTimes(2);
        expect(result.business.consultations.total).toBe(2);
        expect(result.business.bookings.successful).toBe(2);
        expect(result.businessTrend).toEqual([
          {
            minute: '2026-05-21',
            consultations: 10,
            bookingAttempts: 2,
            successfulBookings: 2,
            conversionRate: 20,
            bookingSuccessRate: 100,
          },
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should use distinct user count for non-today business total instead of capped user list', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-05-27T11:00:00+08:00'));
      mockDailyStatsRepository.getLatestDailyStat.mockResolvedValue({ date: '2026-05-26' });
      mockMonitoringRecordRepository.getDashboardOverviewStats
        .mockResolvedValueOnce({
          ...defaultOverview,
          activeUsers: 1000,
        })
        .mockResolvedValueOnce(defaultOverview);
      mockUserHostingService.countActiveUsersByDateRange
        .mockResolvedValueOnce(1234)
        .mockResolvedValueOnce(987);

      try {
        const result = await service.getDashboardOverviewAsync('month');

        expect(result.business.consultations.total).toBe(1234);
        expect(result.businessDelta.consultations).toBe(25.03);
        expect(mockUserHostingService.getActiveUsersByDateRange).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('should throw on error without catching', async () => {
      mockMonitoringRecordRepository.getDashboardOverviewStats.mockRejectedValue(
        new Error('Aggregator error'),
      );

      await expect(service.getDashboardOverviewAsync('today')).rejects.toThrow('Aggregator error');
    });
  });

  // ========================================
  // 概览缓存 stale-while-revalidate
  // ========================================

  describe('overview cache (stale-while-revalidate)', () => {
    // 只假 Date（控制缓存新鲜度判定），保留真实定时器/微任务，方便 flush 后台刷新
    const useDateOnlyFakeTimers = (iso: string) => {
      jest.useFakeTimers({
        doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
      });
      jest.setSystemTime(new Date(iso));
    };
    const flushBackgroundRefresh = () => new Promise((resolve) => setTimeout(resolve, 0));

    afterEach(() => {
      jest.useRealTimers();
    });

    it('新鲜期内命中缓存，不重复查询', async () => {
      useDateOnlyFakeTimers('2026-07-06T10:00:00+08:00');

      const first = await service.getDashboardOverviewAsync('week');
      mockMonitoringRecordRepository.getDashboardOverviewStats.mockClear();

      jest.setSystemTime(new Date('2026-07-06T10:00:30+08:00'));
      const second = await service.getDashboardOverviewAsync('week');

      expect(second).toBe(first);
      expect(mockMonitoringRecordRepository.getDashboardOverviewStats).not.toHaveBeenCalled();
    });

    it('过期但在可服务窗口内：立即返回旧值并后台刷新', async () => {
      useDateOnlyFakeTimers('2026-07-06T10:00:00+08:00');

      const first = await service.getDashboardOverviewAsync('week');
      expect(first.overview.activeUsers).toBe(0);

      // week TTL 60s：61s 后过期但仍在 10 倍窗口内
      jest.setSystemTime(new Date('2026-07-06T10:01:01+08:00'));
      mockMonitoringRecordRepository.getDashboardOverviewStats.mockResolvedValue({
        ...defaultOverview,
        activeUsers: 42,
      });

      const stale = await service.getDashboardOverviewAsync('week');
      expect(stale).toBe(first); // 旧值立即返回，不等重算

      await flushBackgroundRefresh();
      const refreshed = await service.getDashboardOverviewAsync('week');
      expect(refreshed.overview.activeUsers).toBe(42);
    });

    it('超出可服务窗口：同步重算，不再返回旧值', async () => {
      useDateOnlyFakeTimers('2026-07-06T10:00:00+08:00');

      const first = await service.getDashboardOverviewAsync('week');

      // week TTL 60s × 10 倍窗口 = 600s，再往后就彻底失效
      jest.setSystemTime(new Date('2026-07-06T10:11:00+08:00'));
      mockMonitoringRecordRepository.getDashboardOverviewStats.mockResolvedValue({
        ...defaultOverview,
        activeUsers: 42,
      });

      const recomputed = await service.getDashboardOverviewAsync('week');
      expect(recomputed).not.toBe(first);
      expect(recomputed.overview.activeUsers).toBe(42);
    });

    it('twoMonths TTL 放宽到 5 分钟：61s 后仍新鲜', async () => {
      useDateOnlyFakeTimers('2026-07-06T10:00:00+08:00');

      const first = await service.getDashboardOverviewAsync('twoMonths');
      mockMonitoringRecordRepository.getDashboardOverviewStats.mockClear();

      jest.setSystemTime(new Date('2026-07-06T10:01:01+08:00'));
      const second = await service.getDashboardOverviewAsync('twoMonths');

      expect(second).toBe(first);
      expect(mockMonitoringRecordRepository.getDashboardOverviewStats).not.toHaveBeenCalled();
    });

    it('后台刷新失败不影响返回旧值，也不缓存失败结果', async () => {
      useDateOnlyFakeTimers('2026-07-06T10:00:00+08:00');

      const first = await service.getDashboardOverviewAsync('week');

      jest.setSystemTime(new Date('2026-07-06T10:01:01+08:00'));
      mockMonitoringRecordRepository.getDashboardOverviewStats.mockRejectedValue(new Error('boom'));

      const stale = await service.getDashboardOverviewAsync('week');
      expect(stale).toBe(first);

      await flushBackgroundRefresh();
      // 刷新失败后旧值仍可继续服务（仍在可服务窗口内）
      const again = await service.getDashboardOverviewAsync('week');
      expect(again).toBe(first);
    });
  });

  // ========================================
  // 数据覆盖标注（dataCoverage）
  // ========================================

  describe('dataCoverage', () => {
    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
      });
      jest.setSystemTime(new Date('2026-07-06T12:00:00+08:00'));
      mockDailyStatsRepository.getEarliestStatDate.mockResolvedValue('2026-04-15');
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('twoMonths：对比周期起点早于覆盖起点 → previousPeriodCovered=false', async () => {
      // current: 05-08 起（≥04-15 覆盖）；previous: 03-09 起（<04-15 未覆盖）
      const result = await service.getDashboardOverviewAsync('twoMonths');

      expect(result.dataCoverage).toEqual({
        startDate: '2026-04-15',
        currentPeriodCovered: true,
        previousPeriodCovered: false,
      });
    });

    it('threeMonths：当前周期起点也早于覆盖起点 → 两个标记都为 false', async () => {
      // current: 04-08 起（<04-15）；previous: 01-08 起（<04-15）
      const result = await service.getDashboardOverviewAsync('threeMonths');

      expect(result.dataCoverage).toEqual({
        startDate: '2026-04-15',
        currentPeriodCovered: false,
        previousPeriodCovered: false,
      });
    });

    it('week：两个周期都在覆盖范围内 → 全部为 true', async () => {
      const result = await service.getDashboardOverviewAsync('week');

      expect(result.dataCoverage).toEqual({
        startDate: '2026-04-15',
        currentPeriodCovered: true,
        previousPeriodCovered: true,
      });
    });

    it('覆盖起点查询失败 → fail-open 按全覆盖处理', async () => {
      mockDailyStatsRepository.getEarliestStatDate.mockRejectedValue(new Error('db down'));

      const result = await service.getDashboardOverviewAsync('twoMonths');

      expect(result.dataCoverage).toEqual({
        startDate: null,
        currentPeriodCovered: true,
        previousPeriodCovered: true,
      });
    });

    it('小组路径用原始流水表覆盖起点判断', async () => {
      // 原始表只保留 30 天：twoMonths 连当前周期都未完全覆盖
      mockMonitoringRecordRepository.getEarliestRecordDate.mockResolvedValue(
        new Date('2026-06-05T00:00:00+08:00'),
      );

      const result = await service.getDashboardOverviewAsync('twoMonths', ['A组']);

      expect(result.dataCoverage).toEqual({
        startDate: '2026-06-05',
        currentPeriodCovered: false,
        previousPeriodCovered: false,
      });
      // 小组路径不应误用日聚合表的覆盖起点
      expect(mockDailyStatsRepository.getEarliestStatDate).not.toHaveBeenCalled();
    });
  });

  // ========================================
  // buildBusinessTrend (public method)
  // ========================================

  describe('buildBusinessTrend', () => {
    it('should return empty array when no records', () => {
      const result = service.buildBusinessTrend([], 'today');

      expect(result).toEqual([]);
    });

    it('should group records by minute for today range', () => {
      const now = new Date('2026-03-11T10:00:00.000Z').getTime();
      const records = [
        buildRecord({ receivedAt: now, userId: 'user-1' }),
        buildRecord({ messageId: 'msg-2', receivedAt: now + 30 * 1000, userId: 'user-2' }), // same minute
        buildRecord({ messageId: 'msg-3', receivedAt: now + 60 * 1000, userId: 'user-3' }), // next minute
      ];

      const result = service.buildBusinessTrend(records, 'today');

      // First two records are in the same minute bucket
      expect(result.length).toBeGreaterThanOrEqual(1);
    });

    it('should group records by day for week/month range', () => {
      const day1 = new Date('2026-03-11T10:00:00.000Z').getTime();
      const day2 = new Date('2026-03-12T10:00:00.000Z').getTime();
      const records = [
        buildRecord({ receivedAt: day1, userId: 'user-1' }),
        buildRecord({ messageId: 'msg-2', receivedAt: day2, userId: 'user-2' }),
      ];

      const result = service.buildBusinessTrend(records, 'week');

      expect(result).toHaveLength(2);
      expect(result[0].minute).toContain('2026-03-11');
      expect(result[1].minute).toContain('2026-03-12');
    });

    it('should count unique consultations per bucket', () => {
      const now = new Date('2026-03-11T10:00:00.000Z').getTime();
      const records = [
        buildRecord({ receivedAt: now, userId: 'user-1' }),
        buildRecord({ messageId: 'msg-2', receivedAt: now + 10 * 1000, userId: 'user-1' }), // same user
        buildRecord({ messageId: 'msg-3', receivedAt: now + 20 * 1000, userId: 'user-2' }),
      ];

      const result = service.buildBusinessTrend(records, 'today');

      expect(result[0].consultations).toBe(2); // 2 unique users
    });

    it('should count booking attempts from agentInvocation response', () => {
      const now = new Date('2026-03-11T10:00:00.000Z').getTime();
      const records = [
        buildRecord({
          receivedAt: now,
          userId: 'user-1',
          agentInvocation: {
            request: {},
            response: {
              messages: [
                {
                  parts: [
                    {
                      type: 'dynamic-tool',
                      toolName: 'duliday_interview_booking',
                      state: 'output-available',
                      output: { type: 'object', object: { success: true } },
                    },
                  ],
                },
              ],
            },
            isFallback: false,
          },
        }),
      ];

      const result = service.buildBusinessTrend(records, 'today');

      expect(result[0].bookingAttempts).toBe(1);
      expect(result[0].successfulBookings).toBe(1);
      expect(result[0].bookingSuccessRate).toBe(100);
    });

    it('should return sorted results by time ascending', () => {
      const day1 = new Date('2026-03-11T10:00:00.000Z').getTime();
      const day2 = new Date('2026-03-09T10:00:00.000Z').getTime();
      const records = [
        buildRecord({ receivedAt: day1 }),
        buildRecord({ messageId: 'msg-2', receivedAt: day2 }),
      ];

      const result = service.buildBusinessTrend(records, 'week');

      expect(new Date(result[0].minute).getTime()).toBeLessThan(
        new Date(result[1].minute).getTime(),
      );
    });

    it('should calculate conversionRate correctly', () => {
      const now = new Date('2026-03-11T10:00:00.000Z').getTime();
      const records = [
        buildRecord({ receivedAt: now, userId: 'user-1' }),
        buildRecord({ messageId: 'msg-2', receivedAt: now + 10 * 1000, userId: 'user-2' }),
      ];
      // No booking attempts, conversionRate should be 0
      const result = service.buildBusinessTrend(records, 'today');
      expect(result[0].conversionRate).toBe(0);
    });

    it('should skip records without userId for consultation count', () => {
      const now = new Date('2026-03-11T10:00:00.000Z').getTime();
      const records = [
        buildRecord({ receivedAt: now, userId: undefined }),
        buildRecord({ messageId: 'msg-2', receivedAt: now + 10 * 1000, userId: 'user-1' }),
      ];

      const result = service.buildBusinessTrend(records, 'today');

      expect(result[0].consultations).toBe(1); // only user-1
    });
  });

  // ========================================
  // prewarmDashboardOverview
  // ========================================

  describe('prewarmDashboardOverview', () => {
    it('should warm bounded dashboard ranges and leave the all-history range on demand', async () => {
      const spy = jest.spyOn(service, 'getDashboardOverviewAsync').mockResolvedValue({} as never);

      await service.prewarmDashboardOverview();

      // 全历史档成本随保留期增长，不进入每 2 分钟的固定预热轮次。
      expect(spy.mock.calls.map((c) => c[0])).toEqual([
        'today',
        'week',
        'month',
        'twoMonths',
        'threeMonths',
      ]);
      expect(spy.mock.calls.every((c) => Array.isArray(c[1]) && c[1].length === 0)).toBe(true);
      spy.mockRestore();
    });

    it('should keep going when one range fails', async () => {
      const spy = jest
        .spyOn(service, 'getDashboardOverviewAsync')
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue({} as never);

      await expect(service.prewarmDashboardOverview()).resolves.toBeUndefined();

      expect(spy).toHaveBeenCalledTimes(5);
      spy.mockRestore();
    });

    it('should skip a new tick while the previous prewarm round is still running', async () => {
      let releaseFirstRange!: () => void;
      const firstRangePending = new Promise<never>((resolve) => {
        releaseFirstRange = () => resolve({} as never);
      });
      const spy = jest
        .spyOn(service, 'getDashboardOverviewAsync')
        .mockReturnValueOnce(firstRangePending)
        .mockResolvedValue({} as never);

      const firstTick = service.prewarmDashboardOverview();
      await Promise.resolve();
      await service.prewarmDashboardOverview();

      expect(spy).toHaveBeenCalledTimes(1);

      releaseFirstRange();
      await firstTick;
      expect(spy).toHaveBeenCalledTimes(5);

      await service.prewarmDashboardOverview();
      expect(spy).toHaveBeenCalledTimes(10);
      spy.mockRestore();
    });

    it('should not warm anything unless DASHBOARD_PREWARM_ENABLED=true (default off)', async () => {
      // 第 1 次读 READ_ONLY_PREVIEW=false，第 2 次读 DASHBOARD_PREWARM_ENABLED=false
      mockConfigService.get.mockReturnValueOnce('false').mockReturnValueOnce('false');
      const spy = jest.spyOn(service, 'getDashboardOverviewAsync').mockResolvedValue({} as never);

      await service.prewarmDashboardOverview();

      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('should not warm anything in read-only preview', async () => {
      mockConfigService.get.mockReturnValueOnce('true');
      const spy = jest.spyOn(service, 'getDashboardOverviewAsync').mockResolvedValue({} as never);

      await service.prewarmDashboardOverview();

      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });
});
