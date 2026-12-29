import { StrideSenders } from '@biz/hosting-config/services/stride-senders.service';
const senders = {
  current: jest.fn(
    async (ids: string[]) =>
      new Map(
        ids.map((id) => [
          id,
          { imBotId: id, platformId: id, tenantId: 't', groupId: 'g', revision: 1 },
        ]),
      ),
  ),
  match: StrideSenders.prototype.match,
  resolve: jest.fn(async (id: string) => ({ platformId: id })),
};
import { RedisLeaseService } from '@infra/queue/redis-lease.service';
import { QueueFailureService } from '@infra/queue/queue-failure.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bull';
import { GroupTaskProcessor } from '@biz/group-task/queue/group-task.processor';
import { LlmExecutorService } from '@/llm/llm-executor.service';
import { RedisService } from '@infra/redis/redis.service';
import { GroupResolverService } from '@biz/group-task/services/group-resolver.service';
import { NotificationSenderService } from '@biz/group-task/services/notification-sender.service';
import { BrandRotationService } from '@biz/group-task/services/brand-rotation.service';
import { OrderGrabStrategy } from '@biz/group-task/strategies/order-grab.strategy';
import { PartTimeJobStrategy } from '@biz/group-task/strategies/part-time-job.strategy';
import { StoreManagerStrategy } from '@biz/group-task/strategies/store-manager.strategy';
import { WorkTipsStrategy } from '@biz/group-task/strategies/work-tips.strategy';
import {
  GROUP_TASK_QUEUE_NAME,
  GroupTaskJobName,
  PlanJobData,
  PrepareJobData,
  SendJobData,
  SummarizeJobData,
  groupTaskDailySentKey,
  groupTaskBotDispatchLockKey,
  groupTaskBotLastDispatchKey,
  groupTaskMsgKey,
  groupTaskResultKey,
} from '@biz/group-task/queue/group-task-queue.constants';
import { GroupTaskType, TimeSlot } from '@biz/group-task/group-task.types';

/**
 * 群任务 Bull 处理器的幂等 + 故障恢复语义是止住"部署打断发群"的关键，
 * 本 spec 专注：
 *   - plan 能把群切成 prepare job 并在空群时直接 summarize
 *   - prepare 只调用一次 fetchData / AI，然后按 delay 扇出 send
 *   - send 在"已发送幂等键"存在时短路跳过，在发送成功后写入幂等键
 *   - send 发送失败时不写幂等键，让 Bull 重试生效
 *   - summarize 聚合各群 result，回落 failed 表示"结果丢失"的群
 */
describe('GroupTaskProcessor', () => {
  let processor: GroupTaskProcessor;
  let queueMock: { add: jest.Mock; on: jest.Mock; process: jest.Mock; client: { status: string } };
  let redisMock: {
    setex: jest.Mock;
    get: jest.Mock;
    exists: jest.Mock;
    setNx: jest.Mock;
    del: jest.Mock;
    eval: jest.Mock;
    getClient: jest.Mock;
  };
  let groupResolver: { resolveGroups: jest.Mock; hasCurrentTag: jest.Mock };
  let notificationSender: {
    sendToGroup: jest.Mock;
    sendTextToGroup: jest.Mock;
    reportToFeishu: jest.Mock;
  };
  let brandRotation: { recordPushedBrand: jest.Mock };
  let llm: { generateSimple: jest.Mock };
  let partTimeStrategy: {
    type: GroupTaskType;
    tagPrefix: string;
    needsAI: boolean;
    fetchData: jest.Mock;
    buildPrompt: jest.Mock;
    prepareTask?: jest.Mock;
    appendFooter?: jest.Mock;
  };

  const mkGroup = (overrides: Partial<Record<string, unknown>> = {}) => ({
    imRoomId: 'room-1',
    groupName: '群A',
    city: '上海',
    industry: '餐饮',
    tag: '兼职群',
    imBotId: 'bot-1',
    token: 'token-1',
    ...overrides,
  });

  beforeEach(async () => {
    queueMock = {
      add: jest.fn().mockResolvedValue({ id: 'queued' }),
      on: jest.fn(),
      process: jest.fn(),
      client: { status: 'ready' },
    };

    redisMock = {
      setex: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockResolvedValue(null),
      exists: jest.fn().mockResolvedValue(0),
      setNx: jest.fn().mockResolvedValue(true),
      del: jest.fn().mockResolvedValue(1),
      eval: jest.fn().mockResolvedValue(1),
      getClient: jest.fn(),
    };

    groupResolver = {
      resolveGroups: jest.fn().mockResolvedValue([]),
      hasCurrentTag: jest.fn().mockResolvedValue(true),
    };

    notificationSender = {
      sendToGroup: jest.fn().mockResolvedValue(undefined),
      sendTextToGroup: jest.fn().mockResolvedValue(undefined),
      reportToFeishu: jest.fn().mockResolvedValue(undefined),
    };

    brandRotation = {
      recordPushedBrand: jest.fn().mockResolvedValue(undefined),
    };

    llm = {
      generateSimple: jest.fn().mockResolvedValue('AI 生成消息'),
    };

    partTimeStrategy = {
      type: GroupTaskType.PART_TIME_JOB,
      tagPrefix: '兼职群',
      needsAI: true,
      fetchData: jest.fn(),
      buildPrompt: jest.fn().mockReturnValue({ systemPrompt: 'sys', userMessage: 'usr' }),
      prepareTask: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: StrideSenders, useValue: senders },
        RedisLeaseService,
        { provide: QueueFailureService, useValue: { report: jest.fn(), exhausted: jest.fn() } },
        GroupTaskProcessor,
        { provide: getQueueToken(GROUP_TASK_QUEUE_NAME), useValue: queueMock },
        { provide: LlmExecutorService, useValue: llm },
        { provide: RedisService, useValue: redisMock },
        { provide: GroupResolverService, useValue: groupResolver },
        { provide: NotificationSenderService, useValue: notificationSender },
        { provide: BrandRotationService, useValue: brandRotation },
        {
          provide: OrderGrabStrategy,
          useValue: { type: GroupTaskType.ORDER_GRAB, tagPrefix: '抢单群' },
        },
        { provide: PartTimeJobStrategy, useValue: partTimeStrategy },
        {
          provide: StoreManagerStrategy,
          useValue: { type: GroupTaskType.STORE_MANAGER, tagPrefix: '店长群' },
        },
        {
          provide: WorkTipsStrategy,
          useValue: { type: GroupTaskType.WORK_TIPS, tagPrefix: '工作群' },
        },
      ],
    }).compile();

    processor = module.get(GroupTaskProcessor);
  });

  const invokeHandler = async <T>(name: GroupTaskJobName, data: T): Promise<unknown> => {
    const handler = (processor as unknown as Record<string, (job: unknown) => Promise<unknown>>)[
      name === GroupTaskJobName.PLAN
        ? 'handlePlan'
        : name === GroupTaskJobName.PREPARE
          ? 'handlePrepare'
          : name === GroupTaskJobName.SEND
            ? 'handleSend'
            : 'handleSummarize'
    ];
    return handler.call(processor, {
      data,
      update: jest.fn().mockResolvedValue(undefined),
      discard: jest.fn(),
    } as unknown);
  };

  describe('plan', () => {
    it('should enqueue summarize immediately when no groups match', async () => {
      groupResolver.resolveGroups.mockResolvedValue([]);

      const planData: PlanJobData = {
        execId: 'exec-empty',
        type: GroupTaskType.PART_TIME_JOB,
        timeSlot: undefined,
        dryRun: false,
        sendDelayMs: 0,
        startedAt: Date.UTC(2026, 3, 20, 5, 30, 0),
        trigger: 'cron',
      };

      await invokeHandler(GroupTaskJobName.PLAN, planData);

      // meta 写入 + summarize 入队；没有 prepare
      expect(groupResolver.resolveGroups).toHaveBeenCalledWith('兼职群', { forceRefresh: true });
      const addedJobNames = queueMock.add.mock.calls.map((c) => c[0]);
      expect(addedJobNames).toEqual([GroupTaskJobName.SUMMARIZE]);
      expect(partTimeStrategy.prepareTask).not.toHaveBeenCalled();
    });

    it('创建前排除 B，生成前重新选择代表群，全部失效不生成也不派发', async () => {
      const groups = ['B', 'A', 'C'].map((imBotId) =>
        mkGroup({ imBotId, imRoomId: 'room-' + imBotId }),
      );
      groupResolver.resolveGroups.mockResolvedValue(groups);
      const permitted = await senders.current(['A', 'C']);
      senders.current.mockResolvedValueOnce(permitted);
      await invokeHandler(GroupTaskJobName.PLAN, {
        execId: 'exec-mix',
        type: GroupTaskType.PART_TIME_JOB,
        dryRun: false,
        sendDelayMs: 1000,
        startedAt: Date.now(),
        trigger: 'cron',
      });
      const prepared = queueMock.add.mock.calls.find(
        ([name]) => name === GroupTaskJobName.PREPARE,
      )![1];
      expect(
        prepared.targets.map((t: PrepareJobData['targets'][number]) => t.group.imBotId),
      ).toEqual(['A', 'C']);
      const planned = {
        ...prepared,
        targets: groups.map((group, globalIndex) => ({ group, globalIndex })),
        totalGroups: 3,
      };
      partTimeStrategy.fetchData.mockResolvedValue({
        hasData: true,
        payload: { brand: 'demo' },
        summary: 'demo',
      });
      queueMock.add.mockClear();
      senders.current.mockResolvedValueOnce(permitted);
      await invokeHandler(GroupTaskJobName.PREPARE, planned);
      expect(partTimeStrategy.fetchData.mock.calls[0][0].imBotId).toBe('A');
      expect(llm.generateSimple).toHaveBeenCalledTimes(1);
      expect(
        queueMock.add.mock.calls
          .filter(([name]) => name === GroupTaskJobName.SEND)
          .map(([, data]) => data.group.imBotId),
      ).toEqual(['A', 'C']);
      queueMock.add.mockClear();
      senders.current.mockResolvedValueOnce(new Map());
      await invokeHandler(GroupTaskJobName.PREPARE, planned);
      expect(llm.generateSimple).toHaveBeenCalledTimes(1);
      expect(queueMock.add).not.toHaveBeenCalled();
    });

    it('should split groups by city+industry and stagger send via globalIndex', async () => {
      const groups = [
        mkGroup({ imRoomId: 'r-sh-餐', groupName: '上海餐1' }),
        mkGroup({ imRoomId: 'r-sh-餐-2', groupName: '上海餐2' }),
        mkGroup({ imRoomId: 'r-sh-零', groupName: '上海零', industry: '零售' }),
      ];
      groupResolver.resolveGroups.mockResolvedValue(groups);

      const planData: PlanJobData = {
        execId: 'exec-plan',
        type: GroupTaskType.PART_TIME_JOB,
        timeSlot: undefined,
        dryRun: false,
        sendDelayMs: 60_000,
        startedAt: Date.UTC(2026, 3, 20, 5, 30, 0),
        trigger: 'cron',
      };

      await invokeHandler(GroupTaskJobName.PLAN, planData);

      const prepareCalls = queueMock.add.mock.calls.filter(
        (c) => c[0] === GroupTaskJobName.PREPARE,
      );
      expect(prepareCalls).toHaveLength(2);

      // targets 带 globalIndex，后续 prepare 生成 send job 时用
      const allTargets = prepareCalls.flatMap((c) => (c[1] as PrepareJobData).targets);
      const indices = allTargets.map((t) => t.globalIndex).sort();
      expect(indices).toEqual([0, 1, 2]);

      // summarize 的 delay 覆盖整次预计耗时
      const summarizeCall = queueMock.add.mock.calls.find(
        (c) => c[0] === GroupTaskJobName.SUMMARIZE,
      );
      expect(summarizeCall?.[2].delay).toBeGreaterThanOrEqual(2 * 60_000);
    });
  });

  describe('prepare', () => {
    it('should skip sends and write skipped results when strategy reports no data', async () => {
      partTimeStrategy.fetchData.mockResolvedValue({
        hasData: false,
        payload: {},
        summary: '无岗位',
      });

      const prepareData: PrepareJobData = {
        execId: 'exec-1',
        type: GroupTaskType.PART_TIME_JOB,
        timeSlot: undefined,
        dryRun: false,
        groupKey: '上海_餐饮',
        targets: [
          { group: mkGroup({ imRoomId: 'r-1', groupName: '群1' }), globalIndex: 0 },
          { group: mkGroup({ imRoomId: 'r-2', groupName: '群2' }), globalIndex: 1 },
        ],
        totalGroups: 2,
        sendDelayMs: 0,
        execDate: '20260420',
      };

      await invokeHandler(GroupTaskJobName.PREPARE, prepareData);

      expect(queueMock.add).not.toHaveBeenCalled();
      // 2 个群各写了一条 skipped 结果
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskResultKey('exec-1', 'r-1'),
        expect.any(Number),
        expect.objectContaining({ status: 'skipped' }),
      );
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskResultKey('exec-1', 'r-2'),
        expect.any(Number),
        expect.objectContaining({ status: 'skipped' }),
      );
    });

    it('should generate AI message once and fan-out N send jobs with staggered delay', async () => {
      partTimeStrategy.fetchData.mockResolvedValue({
        hasData: true,
        payload: { brand: '必胜客', followUpMessage: '欢迎咨询' },
        summary: '上海/餐饮 - 必胜客: 3 个岗位',
      });

      const targets = [
        { group: mkGroup({ imRoomId: 'r-a', groupName: 'A' }), globalIndex: 0 },
        { group: mkGroup({ imRoomId: 'r-b', groupName: 'B' }), globalIndex: 1 },
      ];
      const prepareData: PrepareJobData = {
        execId: 'exec-1',
        type: GroupTaskType.PART_TIME_JOB,
        timeSlot: undefined,
        dryRun: false,
        groupKey: '上海_餐饮',
        targets,
        totalGroups: 2,
        sendDelayMs: 60_000,
        execDate: '20260420',
      };

      await invokeHandler(GroupTaskJobName.PREPARE, prepareData);

      // AI 只调一次（同组共享）
      expect(llm.generateSimple).toHaveBeenCalledTimes(1);

      const sendCalls = queueMock.add.mock.calls.filter((c) => c[0] === GroupTaskJobName.SEND);
      expect(sendCalls).toHaveLength(2);
      // Bull 层先按全局序号做最小错峰；Redis bot 锁负责最终串行兜底
      expect(sendCalls[0][2].delay).toBe(0);
      expect(sendCalls[1][2].delay).toBe(60_000);
      // 每个 send 的 msgRedisKey 相同，读同一份缓存
      expect(sendCalls[0][1].msgRedisKey).toBe(groupTaskMsgKey('exec-1', '上海_餐饮'));
      expect(sendCalls[0][1].msgRedisKey).toBe(sendCalls[1][1].msgRedisKey);

      // 消息缓存也写了 Redis
      expect(redisMock.setNx).toHaveBeenCalledWith(
        groupTaskMsgKey('exec-1', '上海_餐饮'),
        expect.objectContaining({
          message: 'AI 生成消息',
          followUpMessage: '欢迎咨询',
          brand: '必胜客',
        }),
        expect.any(Number),
      );
    });
  });

  describe('send', () => {
    it('does not replay the main text when the follow-up failed and the same Bull job restarts', async () => {
      redisMock.get.mockResolvedValue({ message: 'main', followUpMessage: 'extra', summary: 's' });
      notificationSender.sendTextToGroup.mockRejectedValueOnce(new Error('timeout'));
      const job = {
        data: { ...baseSend },
        update: jest.fn().mockResolvedValue(undefined),
        discard: jest.fn(),
      };
      const send = (
        processor as unknown as { handleSend(job: unknown): Promise<void> }
      ).handleSend.bind(processor);
      await expect(send(job)).rejects.toThrow('timeout');
      expect(job.data.sendAttempted).toBe(true);
      expect(job.discard).toHaveBeenCalled();
      await expect(send(job)).rejects.toThrow('群任务已有发送尝试');
      expect(notificationSender.sendToGroup).toHaveBeenCalledTimes(1);
      expect(notificationSender.sendTextToGroup).toHaveBeenCalledTimes(1);
      expect(job.update.mock.invocationCallOrder[0]).toBeLessThan(
        notificationSender.sendToGroup.mock.invocationCallOrder[0],
      );
    });
    const baseSend: SendJobData = {
      execId: 'exec-1',
      type: GroupTaskType.PART_TIME_JOB,
      timeSlot: undefined,
      dryRun: false,
      group: { ...mkGroup(), imRoomId: 'r-1', groupName: '群1' },
      groupKey: '上海_餐饮',
      msgRedisKey: groupTaskMsgKey('exec-1', '上海_餐饮'),
      execDate: '20260420',
      totalGroups: 1,
      sendDelayMs: 120_000,
    };

    it('发送前撤权只跳过 B，不记成功不改派', async () => {
      redisMock.get.mockResolvedValue({ message: 'hi', summary: 'summary' });
      for (const imBotId of ['A', 'B', 'C']) {
        if (imBotId === 'B') senders.resolve.mockResolvedValueOnce(undefined as never);
        await invokeHandler(GroupTaskJobName.SEND, {
          ...baseSend,
          group: mkGroup({ imBotId, imRoomId: imBotId }),
        });
      }
      expect(notificationSender.sendToGroup.mock.calls.map(([g]) => g.imBotId)).toEqual(['A', 'C']);
    });
    it('排程后已摘标的抢单群会在发送前跳过', async () => {
      redisMock.get.mockResolvedValue({ message: 'hi', summary: 'summary' });
      groupResolver.hasCurrentTag.mockResolvedValue(false);
      const group = { ...baseSend.group, tag: '抢单群' };
      await invokeHandler(GroupTaskJobName.SEND, {
        ...baseSend,
        group,
        type: GroupTaskType.ORDER_GRAB,
      });
      expect(groupResolver.hasCurrentTag).toHaveBeenCalledWith(group, '抢单群');
      expect(notificationSender.sendToGroup).not.toHaveBeenCalled();
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskResultKey(baseSend.execId, group.imRoomId),
        expect.any(Number),
        expect.objectContaining({ status: 'skipped' }),
      );
    });

    it('keeps persisted send attempts pending without replaying any part', async () => {
      await expect(
        invokeHandler(GroupTaskJobName.SEND, {
          ...baseSend,
          sendAttempted: true,
        }),
      ).rejects.toThrow('群任务已有发送尝试');
      expect(notificationSender.sendToGroup).not.toHaveBeenCalled();
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskResultKey(baseSend.execId, baseSend.group.imRoomId),
        expect.any(Number),
        expect.objectContaining({ status: 'pending' }),
      );
    });

    it('should short-circuit when daily idempotency key already exists', async () => {
      redisMock.exists.mockResolvedValue(1);

      await invokeHandler(GroupTaskJobName.SEND, baseSend);

      expect(notificationSender.sendToGroup).not.toHaveBeenCalled();
      // 仍写入一条 skipped 结果供 summarize 用
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskResultKey('exec-1', 'r-1'),
        expect.any(Number),
        expect.objectContaining({ status: 'skipped' }),
      );
    });

    it('preserves the original success snapshot when an attempted job is retried', async () => {
      redisMock.exists.mockResolvedValue(1);
      redisMock.get.mockResolvedValue({ status: 'sent', summary: 'confirmed original task' });
      await invokeHandler(GroupTaskJobName.SEND, {
        ...baseSend,
        sendAttempted: true,
      });
      expect(redisMock.setex).not.toHaveBeenCalled();
      expect(notificationSender.sendToGroup).not.toHaveBeenCalled();
    });

    it('keeps an attempted job in dry-run mode when previewed', async () => {
      redisMock.get.mockResolvedValue({ message: 'hi', summary: 's' });
      await invokeHandler(GroupTaskJobName.SEND, {
        ...baseSend,
        dryRun: true,
        sendAttempted: true,
      });
      expect(notificationSender.sendToGroup).toHaveBeenCalledWith(
        baseSend.group,
        'hi',
        baseSend.type,
        true,
      );
    });

    it('should send, then set idempotency key and record brand rotation on success', async () => {
      redisMock.exists.mockResolvedValue(0);
      redisMock.get.mockResolvedValue({
        message: 'hi',
        followUpMessage: 'follow',
        brand: '必胜客',
        summary: 's',
      });

      await invokeHandler(GroupTaskJobName.SEND, baseSend);

      expect(notificationSender.sendToGroup).toHaveBeenCalledWith(
        baseSend.group,
        'hi',
        GroupTaskType.PART_TIME_JOB,
        false,
      );
      expect(notificationSender.sendTextToGroup).toHaveBeenCalledWith(
        baseSend.group,
        'follow',
        false,
      );
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskDailySentKey(GroupTaskType.PART_TIME_JOB, '20260420', undefined, 'r-1'),
        expect.any(Number),
        '1',
      );
      expect(brandRotation.recordPushedBrand).toHaveBeenCalledWith('r-1', '必胜客');
    });

    it('should wait a random 2-4 minutes before a subsequent group', async () => {
      const now = Date.now();
      redisMock.get.mockImplementation(async (key: string) =>
        key === groupTaskBotLastDispatchKey('bot-1') ? now : { message: 'hi', summary: 's' },
      );
      const delaySpy = jest
        .spyOn(processor as never, 'delay')
        .mockResolvedValue(undefined as never);
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);

      await invokeHandler(GroupTaskJobName.SEND, baseSend);

      expect(delaySpy).toHaveBeenCalledWith(180_000);
      randomSpy.mockRestore();
      nowSpy.mockRestore();
    });

    it('does not dispatch on lock exhaustion and sends once when the original job retries', async () => {
      redisMock.get.mockResolvedValue({ message: 'hi', summary: 's' });
      // Advance the bounded acquisition deadline; no real 20-minute wait.
      const now = Date.now();
      const clock = jest
        .spyOn(Date, 'now')
        .mockReturnValueOnce(now)
        .mockReturnValue(now + 1_200_001);
      try {
        await expect(invokeHandler(GroupTaskJobName.SEND, baseSend)).rejects.toThrow(
          '发送锁不可用',
        );
        expect(notificationSender.sendToGroup).not.toHaveBeenCalled();
        expect(redisMock.setex).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
      await invokeHandler(GroupTaskJobName.SEND, baseSend);
      expect(notificationSender.sendToGroup).toHaveBeenCalledTimes(1);
    });

    it('should serialize concurrent send jobs for the same bot', async () => {
      let lockOwner: string | null = null;
      let lastDispatchAt: number | null = null;
      let releaseFirstSend!: () => void;
      const firstSendBlocked = new Promise<void>((resolve) => {
        releaseFirstSend = resolve;
      });

      redisMock.setNx.mockImplementation(async (_key: string, owner: string) => {
        if (lockOwner) return false;
        lockOwner = owner;
        return true;
      });
      redisMock.eval.mockImplementation(
        async (_script: string, _keys: string[], args: string[]) => {
          if (lockOwner === args[0]) {
            lockOwner = null;
            return 1;
          }
          return 0;
        },
      );
      redisMock.get.mockImplementation(async (key: string) => {
        if (key === groupTaskBotLastDispatchKey('bot-1')) return lastDispatchAt;
        return { message: 'hi', summary: 's' };
      });
      redisMock.setex.mockImplementation(async (key: string, _ttl: number, value: unknown) => {
        if (key === groupTaskBotLastDispatchKey('bot-1')) lastDispatchAt = Number(value);
      });
      notificationSender.sendToGroup
        .mockImplementationOnce(() => firstSendBlocked)
        .mockResolvedValueOnce(undefined);
      jest
        .spyOn(processor as unknown as { delay(ms: number): Promise<void> }, 'delay')
        .mockImplementation(async (ms: number) => {
          await new Promise((resolve) => setTimeout(resolve, ms === 1_000 ? 1 : 0));
        });

      const first = invokeHandler(GroupTaskJobName.SEND, baseSend);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const second = invokeHandler(GroupTaskJobName.SEND, {
        ...baseSend,
        execId: 'exec-2',
        group: { ...baseSend.group, imRoomId: 'r-2', groupName: '群2' },
      });
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(notificationSender.sendToGroup).toHaveBeenCalledTimes(1);
      expect(redisMock.setNx).toHaveBeenCalledWith(
        groupTaskBotDispatchLockKey('bot-1'),
        expect.any(String),
        expect.any(Number),
      );

      releaseFirstSend();
      await Promise.all([first, second]);
      expect(notificationSender.sendToGroup).toHaveBeenCalledTimes(2);
    });

    it('preserves uncertain sending as pending without setting a success marker', async () => {
      redisMock.exists.mockResolvedValue(0);
      redisMock.get.mockResolvedValue({ message: 'hi', summary: 's' });
      notificationSender.sendToGroup.mockRejectedValue(new Error('企微限流'));

      await expect(invokeHandler(GroupTaskJobName.SEND, baseSend)).rejects.toThrow('企微限流');

      // 未写入 dailySent key；幂等门仍是打开的，Bull 重试可以再次发送
      const idemCall = redisMock.setex.mock.calls.find(
        ([key]) => typeof key === 'string' && key.startsWith('group-task:sent:'),
      );
      expect(idemCall).toBeUndefined();
      // 但 failed 结果记录已写入，给 summarize 看
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskResultKey('exec-1', 'r-1'),
        expect.any(Number),
        expect.objectContaining({ status: 'pending', error: '企微限流' }),
      );
      expect(redisMock.setex).toHaveBeenCalledWith(
        groupTaskBotLastDispatchKey('bot-1'),
        expect.any(Number),
        expect.any(Number),
      );
      expect(redisMock.eval).toHaveBeenCalled();
    });

    it('should throw when message cache is lost (Bull will retry; if expired, alert surfaces)', async () => {
      redisMock.exists.mockResolvedValue(0);
      redisMock.get.mockResolvedValue(null);

      await expect(invokeHandler(GroupTaskJobName.SEND, baseSend)).rejects.toThrow(/消息缓存丢失/);
    });
  });

  describe('summarize', () => {
    it('should aggregate per-group results and report to Feishu', async () => {
      redisMock.get
        .mockResolvedValueOnce({
          groupKey: '上海_餐饮',
          groupName: 'A',
          status: 'sent',
          summary: 'ok',
          updatedAt: 1,
        })
        .mockResolvedValueOnce({
          groupKey: '上海_餐饮',
          groupName: 'B',
          status: 'failed',
          summary: 'ok',
          error: '企微限流',
          updatedAt: 1,
        });

      const summarizeData: SummarizeJobData = {
        execId: 'exec-1',
        type: GroupTaskType.PART_TIME_JOB,
        timeSlot: undefined,
        dryRun: false,
        totalGroups: 2,
        startedAt: Date.now() - 1000,
        groupIds: ['r-a', 'r-b'],
      };

      await invokeHandler(GroupTaskJobName.SUMMARIZE, summarizeData);

      expect(notificationSender.reportToFeishu).toHaveBeenCalledTimes(1);
      const [result, dryRun] = notificationSender.reportToFeishu.mock.calls[0];
      expect(result).toMatchObject({
        type: GroupTaskType.PART_TIME_JOB,
        totalGroups: 2,
        successCount: 1,
        failedCount: 1,
      });
      expect(result.errors).toEqual([{ groupName: 'B', error: '企微限流' }]);
      expect(dryRun).toBe(false);
    });

    it('keeps missing snapshots pending instead of claiming the external send failed', async () => {
      redisMock.get.mockResolvedValue(null);

      const summarizeData: SummarizeJobData = {
        execId: 'exec-1',
        type: GroupTaskType.PART_TIME_JOB,
        timeSlot: TimeSlot.AFTERNOON,
        dryRun: true,
        totalGroups: 1,
        startedAt: Date.now() - 1000,
        groupIds: ['r-lost'],
      };

      await invokeHandler(GroupTaskJobName.SUMMARIZE, summarizeData);

      const [result] = notificationSender.reportToFeishu.mock.calls[0];
      expect(result.failedCount).toBe(0);
      expect(result.pendingCount).toBe(1);
      expect(result.errors).toEqual([]);
      expect(result.details[0].status).toBe('pending');
    });
  });
});
