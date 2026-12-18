import { Test, TestingModule } from '@nestjs/testing';
import { MessageProcessingRepository } from '@biz/message/repositories/message-processing.repository';
import { SupabaseService } from '@infra/supabase/supabase.service';

function makeQueryMock(result: { data?: unknown; error?: unknown; count?: number }) {
  const chainMethods = [
    'select',
    'insert',
    'update',
    'upsert',
    'delete',
    'eq',
    'neq',
    'gte',
    'lte',
    'gt',
    'lt',
    'in',
    'or',
    'ilike',
    'order',
    'limit',
    'range',
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mock: any = Object.assign(Promise.resolve(result), {});
  for (const m of chainMethods) {
    mock[m] = jest.fn().mockReturnValue(mock);
  }
  return mock;
}

const baseRecord = {
  messageId: 'msg_001',
  chatId: 'chat_001',
  userId: 'user_001',
  userName: 'Alice',
  managerName: 'Bob',
  receivedAt: Date.now(),
  messagePreview: 'Hello',
  replyPreview: 'Hi there',
  status: 'success' as const,
  aiDuration: 1200,
  totalDuration: 1500,
};

describe('MessageProcessingRepository', () => {
  let repository: MessageProcessingRepository;

  const mockSupabaseClient = {
    from: jest.fn(),
    rpc: jest.fn(),
  };

  const mockSupabaseService = {
    getSupabaseClient: jest.fn().mockReturnValue(mockSupabaseClient),
    isClientInitialized: jest.fn().mockReturnValue(true),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockSupabaseService.getSupabaseClient.mockReturnValue(mockSupabaseClient);
    mockSupabaseService.isClientInitialized.mockReturnValue(true);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageProcessingRepository,
        {
          provide: SupabaseService,
          useValue: mockSupabaseService,
        },
      ],
    }).compile();

    repository = module.get<MessageProcessingRepository>(MessageProcessingRepository);
  });

  it('should be defined', () => {
    expect(repository).toBeDefined();
  });

  // ==================== saveMessageProcessingRecord ====================

  describe('saveMessageProcessingRecord', () => {
    it('should return false when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.saveMessageProcessingRecord(baseRecord);

      expect(result).toBe(false);
    });

    it('commits the master and the optional snapshot together', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      mockSupabaseClient.rpc.mockResolvedValue({ data: true, error: null });
      const snapshot = { response: { toolCalls: [] } };
      expect(
        await repository.saveMessageProcessingRecord({ ...baseRecord, agentInvocation: snapshot }),
      ).toBe(true);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledWith('save_processing_snapshot', {
        p_record: expect.objectContaining({ message_id: baseRecord.messageId }),
        p_request: null,
        p_response: snapshot.response,
      });
      expect(mockSupabaseClient.from).not.toHaveBeenCalled();
    });

    it('把放行和重写逐题分放进响应快照，流水列表只读摘要', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      mockSupabaseClient.rpc.mockResolvedValue({ data: true, error: null });
      const semanticReview = {
        model: 'jev-1.14.0',
        threshold: 0.7,
        scores: { internal_output_leak__model_instruction: 0.2 },
      };
      const step = {
        decision: 'pass' as const,
        riskLevel: 'low' as const,
        repairMode: 'rewrite' as const,
        ruleIds: [],
        blockedRuleIds: [],
        violationTypes: [],
        semanticReview,
      };
      await repository.saveMessageProcessingRecord({
        ...baseRecord,
        agentInvocation: { response: { reply: '已审' } },
        guardrailOutput: {
          steps: [
            { ...step, stage: 'first', decision: 'repair', protocolLeak: true },
            { ...step, stage: 'revised' },
          ],
          repaired: true,
          finalOutcome: 'reply',
        },
      });
      const stored = mockSupabaseClient.rpc.mock.calls[0][1];
      expect(stored.p_response).toEqual({
        reply: '已审',
        guardrailScores: { first: semanticReview, revised: semanticReview },
      });
      expect(stored.p_record.guardrail_output.steps[0].protocolLeak).toBe(true);
      expect(JSON.stringify(stored.p_record)).not.toContain('model_instruction');
    });

    it('keeps a failed snapshot eligible for the caller’s retry', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      mockSupabaseClient.rpc.mockResolvedValue({
        data: null,
        error: { code: '23514', message: 'snapshot rejected' },
      });
      expect(await repository.saveMessageProcessingRecord(baseRecord)).toBe(false);
    });
  });

  it('writes all attempts in the existing snapshot RPC and reads bodies only by both keys', async () => {
    const call = {
      id: 'id',
      provider: 'qwen',
      startedAt: new Date().toISOString(),
      httpStatus: 200,
      complete: true,
      requestBody: 'e30=',
      responseBody: '/wA=',
    };
    mockSupabaseClient.rpc.mockResolvedValue({ data: true, error: null });
    await repository.saveMessageProcessingRecord({ ...baseRecord, modelInvocations: [call] });
    expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
      'save_processing_snapshot',
      expect.objectContaining({ p_invocations: [call] }),
    );

    const page = makeQueryMock({ data: Array.from({ length: 26 }, () => ({ id: 'id' })) });
    mockSupabaseClient.from.mockReturnValue(page);
    const summary = await repository.listModelCalls('msg', 0);
    expect(page.select.mock.calls[0][0]).not.toMatch(/body/);
    expect(page.eq).toHaveBeenCalledWith('message_id', 'msg');
    expect(page.range).toHaveBeenCalledWith(0, 25);
    expect(summary.calls).toHaveLength(25);
    expect(summary.nextOffset).toBe(25);
    const detail = makeQueryMock({ data: [{ request_body: '\\x7b7d', response_body: '\\xff00' }] });
    mockSupabaseClient.from.mockReturnValue(detail);
    expect(await repository.getModelCall('msg', 'id')).toEqual({
      request: { encoding: 'utf8', body: '{}' },
      response: { encoding: 'base64', body: '/wA=' },
    });
    expect(detail.eq.mock.calls).toEqual([
      ['message_id', 'msg'],
      ['id', 'id'],
    ]);
    mockSupabaseClient.from.mockReturnValue(makeQueryMock({ data: [] }));
    await expect(repository.getModelCall('other', 'id')).rejects.toMatchObject({ status: 404 });
    mockSupabaseService.isClientInitialized.mockReturnValue(false);
    await expect(repository.listModelCalls('msg', 0)).rejects.toMatchObject({ status: 503 });
  });

  // ==================== getSlowestMessages ====================

  describe('getSlowestMessages', () => {
    it('should return empty array when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getSlowestMessages();

      expect(result).toEqual([]);
    });

    it('should return mapped slow messages', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const now = Date.now();
      const dbRows = [
        {
          message_id: 'msg_001',
          chat_id: 'chat_001',
          user_id: 'user_001',
          user_name: 'Alice',
          manager_name: 'Bob',
          received_at: new Date(now).toISOString(),
          message_preview: 'Hello',
          reply_preview: 'Hi',
          reply_segments: null,
          status: 'success',
          error: null,
          scenario: null,
          total_duration: 2000,
          queue_duration: null,
          prep_duration: null,
          ai_start_at: null,
          ai_end_at: null,
          ai_duration: 1800,
          send_duration: null,
          token_usage: 100,
          is_fallback: false,
          fallback_success: null,
          batch_id: null,
        },
      ];

      const queryMock = makeQueryMock({ data: dbRows, error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getSlowestMessages();

      expect(result).toHaveLength(1);
      expect(result[0].messageId).toBe('msg_001');
      expect(result[0].aiDuration).toBe(1800);
    });

    it('should apply time range filters when provided', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const now = Date.now();
      const result = await repository.getSlowestMessages(now - 3600000, now, 5);

      expect(result).toEqual([]);
    });

    it('should apply manager filters when provided', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      await repository.getSlowestMessages(undefined, undefined, 10, {
        managerNames: ['LiHanTing'],
      });

      expect(queryMock.ilike).toHaveBeenCalledWith('manager_name', '%LiHanTing%');
    });

    it('should match the subject search term against chat_id as well as user_name', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      await repository.getSlowestMessages(undefined, undefined, 10, {
        userName: ' 6aa215c8ce406a6aeed2ce3d ',
      });

      expect(queryMock.or).toHaveBeenCalledWith(
        'user_name.ilike.%6aa215c8ce406a6aeed2ce3d%,chat_id.ilike.%6aa215c8ce406a6aeed2ce3d%',
      );
      expect(queryMock.ilike).not.toHaveBeenCalled();
    });

    it('should strip PostgREST or-filter delimiters from the subject search term', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      await repository.getSlowestMessages(undefined, undefined, 10, { userName: 'a,b(c)' });

      expect(queryMock.or).toHaveBeenCalledWith('user_name.ilike.%abc%,chat_id.ilike.%abc%');
    });
  });

  // ==================== countProcessingSince ====================

  describe('countProcessingSince', () => {
    it('should run a head-only exact count filtered by status=processing and received_at', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      const queryMock = makeQueryMock({ data: null, error: null, count: 4 });
      mockSupabaseClient.from.mockReturnValue(queryMock);
      const since = Date.now() - 24 * 60 * 60 * 1000;

      const result = await repository.countProcessingSince(since);

      expect(result).toBe(4);
      expect(queryMock.select).toHaveBeenCalledWith('*', { count: 'exact', head: true });
      expect(queryMock.eq).toHaveBeenCalledWith('status', 'processing');
      expect(queryMock.gte).toHaveBeenCalledWith('received_at', new Date(since).toISOString());
    });

    it('should return 0 when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.countProcessingSince(Date.now());

      expect(result).toBe(0);
      expect(mockSupabaseClient.from).not.toHaveBeenCalled();
    });
  });

  // ==================== getSuccessDurationsSince ====================

  describe('getSuccessDurationsSince', () => {
    it('should project only total_duration for success rows since the cutoff, newest first', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      const queryMock = makeQueryMock({
        data: [
          { total_duration: 211000 },
          { total_duration: '5000' },
          { total_duration: null },
          { total_duration: 0 },
        ],
        error: null,
      });
      mockSupabaseClient.from.mockReturnValue(queryMock);
      const since = Date.now() - 60 * 60 * 1000;

      const result = await repository.getSuccessDurationsSince(since, 1000);

      expect(result).toEqual([211000, 5000]);
      expect(queryMock.select).toHaveBeenCalledWith('total_duration');
      expect(queryMock.eq).toHaveBeenCalledWith('status', 'success');
      expect(queryMock.gte).toHaveBeenCalledWith('received_at', new Date(since).toISOString());
      expect(queryMock.order).toHaveBeenCalledWith('received_at', { ascending: false });
      expect(queryMock.limit).toHaveBeenCalledWith(1000);
    });

    it('should return an empty array when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getSuccessDurationsSince(Date.now(), 10);

      expect(result).toEqual([]);
    });
  });

  // ==================== getMessageProcessingRecords ====================

  describe('getMessageProcessingRecords', () => {
    it('should return empty result when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getMessageProcessingRecords({});

      expect(result).toEqual({ records: [], total: 0 });
    });

    it('should return records with total count', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const now = Date.now();
      const dbRow = {
        message_id: 'msg_001',
        chat_id: 'chat_001',
        user_id: 'user_001',
        user_name: 'Alice',
        manager_name: 'Bob',
        received_at: new Date(now).toISOString(),
        message_preview: 'Hello',
        reply_preview: 'Hi',
        reply_segments: null,
        status: 'success',
        error: null,
        scenario: null,
        total_duration: 1500,
        queue_duration: null,
        prep_duration: null,
        ai_start_at: null,
        ai_end_at: null,
        ai_duration: 1200,
        send_duration: null,
        token_usage: 80,
        is_fallback: false,
        fallback_success: null,
        batch_id: null,
      };

      const queryMock = makeQueryMock({ data: [dbRow], error: null, count: 1 });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getMessageProcessingRecords({ limit: 10 });

      expect(result.records).toHaveLength(1);
      expect(result.records[0].messageId).toBe('msg_001');
    });

    it('should skip exact count and heavy diagnostic fields for summary projections', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const now = Date.now();
      const dbRow = {
        message_id: 'msg_001',
        chat_id: 'chat_001',
        user_id: 'user_001',
        user_name: 'Alice',
        manager_name: 'Bob',
        received_at: new Date(now).toISOString(),
        message_preview: 'Hello',
        reply_preview: 'Hi',
        reply_segments: null,
        status: 'success',
        total_duration: 1500,
        queue_duration: null,
        prep_duration: null,
        ai_duration: 1200,
        ttft_ms: 250,
        send_duration: null,
        token_usage: 80,
        is_fallback: false,
        fallback_success: null,
      };

      const queryMock = makeQueryMock({ data: [dbRow], error: null, count: 1 });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getMessageProcessingRecords({
        limit: 10,
        includeTotal: false,
        projection: 'summary',
      });

      expect(result.records).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(mockSupabaseClient.from).toHaveBeenCalledTimes(1);
      expect(queryMock.select).toHaveBeenCalledTimes(1);
      const [selectedColumns] = queryMock.select.mock.calls[0];
      expect(selectedColumns).toContain('message_id');
      expect(selectedColumns).toContain('message_preview:processing_list_message_preview');
      expect(selectedColumns).toContain('reply_preview:processing_list_reply_preview');
      expect(selectedColumns).not.toContain('tool_calls');
      expect(selectedColumns).not.toContain('agent_steps');
      expect(selectedColumns).not.toContain('memory_snapshot');
    });

    it('should filter by status when provided', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null, count: 0 });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getMessageProcessingRecords({ status: 'failure' });

      expect(result.records).toEqual([]);
    });

    it('should filter by manager aliases when provided', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null, count: 0 });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      await repository.getMessageProcessingRecords({
        managerNames: ['LiHanTing', '李涵婷'],
      });

      expect(queryMock.or).toHaveBeenCalledWith(
        'manager_name.ilike.%LiHanTing%,manager_name.ilike.%李涵婷%',
      );
    });
  });

  // ==================== getMessageProcessingRecordById ====================

  describe('getMessageProcessingRecordById', () => {
    it('reads a migrated headquarters detail from the turn snapshot and backfilled timing column', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      const invocation = {
        response: { timings: { durations: { requestToFirstTextDeltaMs: 34 } } },
      };
      mockSupabaseClient.from.mockReturnValue(
        makeQueryMock({
          data: [
            {
              message_id: 'historical',
              chat_id: 'chat',
              status: 'success',
              received_at: '2026-11-19T00:00:00Z',
              ttft_ms: 34,
              message_processing_turn_snapshots: invocation,
            },
          ],
        }),
      );

      expect(await repository.getMessageProcessingRecordById('historical')).toMatchObject({
        messageId: 'historical',
        agentInvocation: invocation,
        ttftMs: 34,
      });
    });

    it('should return null when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getMessageProcessingRecordById('msg_001');

      expect(result).toBeNull();
    });

    it('should return null when record not found', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({ data: [], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getMessageProcessingRecordById('nonexistent');

      expect(result).toBeNull();
    });

    it('should return mapped record when found', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const now = Date.now();
      const dbRow = {
        message_id: 'msg_001',
        chat_id: 'chat_001',
        user_id: 'user_001',
        user_name: 'Alice',
        manager_name: 'Bob',
        received_at: new Date(now).toISOString(),
        message_preview: 'Hello',
        reply_preview: 'Hi',
        reply_segments: null,
        status: 'success',
        error: null,
        scenario: 'interview',
        total_duration: 1500,
        queue_duration: 100,
        prep_duration: 200,
        ai_start_at: null,
        ai_end_at: null,
        ai_duration: 1200,
        send_duration: null,
        token_usage: 100,
        is_fallback: false,
        fallback_success: null,
        batch_id: 'batch_001',
      };

      const queryMock = makeQueryMock({ data: [dbRow], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getMessageProcessingRecordById('msg_001');

      expect(result).not.toBeNull();
      expect(result?.messageId).toBe('msg_001');
      expect(result?.chatId).toBe('chat_001');
      expect(result?.scenario).toBe('interview');
      expect(result?.batchId).toBe('batch_001');
    });

    const detailRow = {
      message_id: 'detail',
      chat_id: 'chat',
      received_at: '2026-11-24T01:00:00Z',
      status: 'success',
    };

    it('将快照分数按步骤还原到流水详情，模型响应不重复返回分数', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      const first = {
        model: 'jev-1.14.0',
        threshold: 0.7,
        scores: { internal_output_leak__internal_name: 0.02 },
      };
      const response = { reply: '已审', guardrailScores: { first } };
      const query = makeQueryMock({
        data: [
          {
            ...detailRow,
            guardrail_output: { steps: [{ stage: 'first', decision: 'pass' }], repaired: false },
            message_processing_turn_snapshots: { request: {}, response },
          },
        ],
      });
      mockSupabaseClient.from.mockReturnValue(query);
      const result = await repository.getMessageProcessingRecordById('detail', 'detail');
      expect(result?.guardrailOutput?.steps[0].semanticReview).toEqual(first);
      expect(result?.agentInvocation).toMatchObject({ response: { reply: '已审' } });
      expect(result?.agentInvocation).not.toHaveProperty('response.guardrailScores');
    });

    it.each(['detail', 'full'] as const)(
      'reads the %s snapshot projection and preserves the tool sequence',
      async (projection) => {
        mockSupabaseService.isClientInitialized.mockReturnValue(true);
        const child = { request: { messages: [] }, response: { reply: 'saved' } };
        const call = { toolName: 'invite', result: 'sent' };
        const query = makeQueryMock({
          data: [
            {
              ...detailRow,
              message_processing_turn_snapshots: child,
              agent_steps: [{ stepIndex: 0 }, { stepIndex: 0 }],
              tool_calls: [{ ...call, stepPosition: 1 }],
            },
          ],
        });
        mockSupabaseClient.from.mockReturnValue(query);
        const result = await repository.getMessageProcessingRecordById('detail', projection);
        expect(query.select.mock.calls[0][0]).toContain(
          projection === 'detail'
            ? 'message_processing_turn_snapshots(request:processing_request_context,response)'
            : 'message_processing_turn_snapshots(request,response)',
        );
        expect(result?.agentInvocation).toEqual({ ...child, isFallback: false });
        expect(result?.agentSteps?.map((step) => step.toolCalls)).toEqual([[], [call]]);
        expect(result?.toolCalls).toEqual([call]);
      },
    );

    it('omits an expired snapshot and keeps the processing record', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      mockSupabaseClient.from.mockReturnValue(
        makeQueryMock({ data: [{ ...detailRow, message_processing_turn_snapshots: null }] }),
      );
      expect(
        (await repository.getMessageProcessingRecordById('detail'))?.agentInvocation,
      ).toBeUndefined();
    });
  });

  // ==================== getMessageStats ====================

  describe('getMessageStats', () => {
    it('should return zeros when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getMessageStats(0, Date.now());

      expect(result).toEqual({ total: 0, success: 0, failed: 0, avgDuration: 0, avgTtft: 0 });
    });

    it('should return aggregated stats', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const rpcResult = {
        data: [
          {
            total_messages: 10,
            success_count: 8,
            failure_count: 2,
            avg_duration: 1500,
            avg_ttft: 420,
          },
        ],
        error: null,
      };
      mockSupabaseClient.rpc.mockReturnValue(Promise.resolve(rpcResult));

      const result = await repository.getMessageStats(Date.now() - 3600000, Date.now());

      expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
        'get_dashboard_overview_stats',
        expect.objectContaining({
          p_start_date: expect.any(String),
          p_end_date: expect.any(String),
        }),
      );
      expect(result).toEqual({
        total: 10,
        success: 8,
        failed: 2,
        avgDuration: 1500,
        avgTtft: 420,
      });
    });

    it('should calculate filtered stats without RPC', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const queryMock = makeQueryMock({
        data: [
          { status: 'success', total_duration: 1000, ttft_ms: '120' },
          { status: 'failure', total_duration: 500, ttft_ms: null },
          { status: 'timeout', total_duration: 0, ttft_ms: '' },
          { status: 'processing', total_duration: null, ttft_ms: null },
        ],
        error: null,
      });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getMessageStats(Date.now() - 3600000, Date.now(), {
        userName: 'Alice',
        managerNames: ['LiHanTing'],
      });

      expect(mockSupabaseClient.rpc).not.toHaveBeenCalled();
      expect(queryMock.or).toHaveBeenCalledWith('user_name.ilike.%Alice%,chat_id.ilike.%Alice%');
      expect(queryMock.ilike).toHaveBeenCalledWith('manager_name', '%LiHanTing%');
      expect(result).toEqual({
        total: 4,
        success: 1,
        failed: 2,
        avgDuration: 750,
        avgTtft: 120,
      });
    });

    it('counts every filtered page and averages positive timings across the whole range', async () => {
      const firstRows = Array.from({ length: 1000 }, (_, index) => ({
        message_id: String(index).padStart(4, '0'),
        status: 'timeout',
        total_duration: index === 0 ? 2000 : null,
        ttft_ms: index === 0 ? 200 : null,
      }));
      const first = makeQueryMock({ data: firstRows });
      const last = makeQueryMock({
        data: [
          { message_id: '1000', status: 'processing', total_duration: null, ttft_ms: null },
          { message_id: '1001', status: 'failure', total_duration: 100, ttft_ms: 10 },
          { message_id: '1002', status: 'success', total_duration: 300, ttft_ms: 30 },
        ],
      });
      mockSupabaseClient.from.mockReturnValueOnce(first).mockReturnValueOnce(last);

      const result = await repository.getMessageStats(0, 10000, { managerNames: ['Alice', 'Bob'] });

      expect(result).toEqual({
        total: 1003,
        success: 1,
        failed: 1001,
        avgDuration: 800,
        avgTtft: 80,
      });
      for (const page of [first, last]) {
        expect(page.order).toHaveBeenCalledWith('message_id', { ascending: true });
        expect(page.or).toHaveBeenCalledWith('manager_name.ilike.%Alice%,manager_name.ilike.%Bob%');
      }
      expect(first.gt).not.toHaveBeenCalled();
      expect(last.gt).toHaveBeenCalledWith('message_id', '0999');
    });

    it('discards partial stats if a later page cannot be read', async () => {
      const first = makeQueryMock({
        data: Array.from({ length: 1000 }, (_, index) => ({
          message_id: String(index),
          status: 'failure',
        })),
      });
      const error = makeQueryMock({ data: null, error: { code: '42501', message: 'Read failed' } });
      mockSupabaseClient.from.mockReturnValueOnce(first).mockReturnValueOnce(error);

      await expect(repository.getMessageStats(0, 10000, { userName: 'Alice' })).resolves.toEqual({
        total: 0,
        success: 0,
        failed: 0,
        avgDuration: 0,
        avgTtft: 0,
      });
    });
  });

  // ==================== getActiveUsers ====================

  describe('getActiveUsers', () => {
    it('should return empty array when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getActiveUsers(new Date(), new Date());

      expect(result).toEqual([]);
    });

    it('should return aggregated user data from RPC', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const now = new Date().toISOString();
      const rpcRows = [
        {
          user_id: 'user_001',
          user_name: 'Alice',
          chat_id: 'chat_001',
          message_count: '2',
          token_usage: '150',
          first_active_at: now,
          last_active_at: now,
        },
        {
          user_id: 'user_002',
          user_name: 'Bob',
          chat_id: 'chat_002',
          message_count: '1',
          token_usage: '75',
          first_active_at: now,
          last_active_at: now,
        },
      ];

      mockSupabaseClient.rpc.mockResolvedValue({ data: rpcRows, error: null });

      const result = await repository.getActiveUsers(new Date(), new Date());

      expect(result).toHaveLength(2);
      expect(result[0].userId).toBe('user_001');
      expect(result[0].messageCount).toBe(2);
      expect(result[0].tokenUsage).toBe(150);
      expect(result[1].userId).toBe('user_002');
    });

    it('should return empty array when RPC returns null', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);
      mockSupabaseClient.rpc.mockResolvedValue({ data: null, error: null });

      const result = await repository.getActiveUsers(new Date(), new Date());

      expect(result).toEqual([]);
    });
  });

  // ==================== getDailyUserStats ====================

  describe('getDailyUserStats', () => {
    it('should return empty array when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getDailyUserStats(new Date(), new Date());

      expect(result).toEqual([]);
    });

    it('should return pre-aggregated stats from RPC', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const rpcRows = [
        { stat_date: '2026-03-10', unique_users: '2', message_count: '3', token_usage: '225' },
        { stat_date: '2026-03-11', unique_users: '1', message_count: '1', token_usage: '200' },
      ];

      mockSupabaseClient.rpc.mockResolvedValue({ data: rpcRows, error: null });

      const result = await repository.getDailyUserStats(new Date(), new Date());

      expect(result).toHaveLength(2);
      const day10 = result.find((d) => d.date === '2026-03-10');
      expect(day10?.messageCount).toBe(3);
      expect(day10?.uniqueUsers).toBe(2);
      expect(day10?.tokenUsage).toBe(225);
    });
  });

  // ==================== getRecordsByTimeRange ====================

  describe('getRecordsByTimeRange', () => {
    it('should return empty array when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.getRecordsByTimeRange(0, Date.now());

      expect(result).toEqual([]);
    });

    it('should return mapped records', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const now = Date.now();
      const dbRow = {
        message_id: 'msg_001',
        chat_id: 'chat_001',
        user_id: 'user_001',
        user_name: 'Alice',
        manager_name: 'Bob',
        received_at: new Date(now).toISOString(),
        message_preview: 'Test msg',
        reply_preview: 'Test reply',
        reply_segments: null,
        status: 'success',
        error: null,
        scenario: null,
        total_duration: 1500,
        queue_duration: null,
        prep_duration: null,
        ai_start_at: null,
        ai_end_at: null,
        ai_duration: 1200,
        send_duration: null,
        token_usage: 80,
        is_fallback: false,
        fallback_success: null,
        batch_id: null,
      };

      const queryMock = makeQueryMock({ data: [dbRow], error: null });
      mockSupabaseClient.from.mockReturnValue(queryMock);

      const result = await repository.getRecordsByTimeRange(now - 3600000, now);

      expect(result).toHaveLength(1);
      expect(result[0].messageId).toBe('msg_001');
    });
  });

  // ==================== cleanupMessageProcessingRecords ====================

  describe('cleanupMessageProcessingRecords', () => {
    it('should return 0 when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.cleanupMessageProcessingRecords(14);

      expect(result).toBe(0);
    });

    it('should return deleted count from RPC', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      mockSupabaseClient.rpc.mockResolvedValue({
        data: [{ deleted_count: '35' }],
        error: null,
      });

      const result = await repository.cleanupMessageProcessingRecords(14);

      expect(result).toBe(35);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledWith('cleanup_message_processing_records', {
        days_to_keep: 14,
      });
    });

    it('should return 0 when RPC returns error (BaseRepository.rpc swallows errors and returns null)', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      // BaseRepository.rpc() catches errors internally via handleError() and returns null.
      // cleanupMessageProcessingRecords() receives null from rpc(), not a thrown error.
      mockSupabaseClient.rpc.mockResolvedValue({
        data: null,
        error: { message: 'RPC failed', code: '42P01' },
      });

      const result = await repository.cleanupMessageProcessingRecords(14);

      expect(result).toBe(0);
    });
  });

  describe('deleteExpiredAgentInvocations', () => {
    it('skips cleanup when Supabase is unavailable', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);
      expect(await repository.deleteExpiredAgentInvocations()).toBe(0);
      expect(mockSupabaseClient.rpc).not.toHaveBeenCalled();
    });

    it('retains 90 days by default and counts an RPC row-set result', async () => {
      mockSupabaseClient.rpc.mockResolvedValue({
        data: [{ delete_expired_agent_invocations: '20' }],
        error: null,
      });
      expect(await repository.deleteExpiredAgentInvocations()).toBe(20);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledTimes(1);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledWith('delete_expired_agent_invocations', {
        p_days_old: 90,
        p_limit: 200,
      });
    });

    it('stops at the first partial batch and honors explicit retention', async () => {
      mockSupabaseClient.rpc
        .mockResolvedValueOnce({ data: 200, error: null })
        .mockResolvedValueOnce({ data: 35, error: null });
      expect(await repository.deleteExpiredAgentInvocations(7)).toBe(235);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledTimes(2);
      expect(mockSupabaseClient.rpc).toHaveBeenNthCalledWith(
        2,
        'delete_expired_agent_invocations',
        {
          p_days_old: 7,
          p_limit: 200,
        },
      );
    });

    it('stops at the batch cap when there is a backlog', async () => {
      mockSupabaseClient.rpc.mockResolvedValue({ data: 2, error: null });
      expect(await repository.deleteExpiredAgentInvocations(90, 2)).toBe(200);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledTimes(100);
    });
  });

  // ==================== interruptStalePostProcessing ====================

  describe('interruptStalePostProcessing', () => {
    it('should skip when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.interruptStalePostProcessing();

      expect(result).toBe(0);
      expect(mockSupabaseClient.rpc).not.toHaveBeenCalled();
    });

    it('should mark stale running post-processing as interrupted', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      mockSupabaseClient.rpc.mockResolvedValue({ data: 3, error: null });

      const result = await repository.interruptStalePostProcessing(30);

      expect(result).toBe(3);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledWith('interrupt_stale_post_processing', {
        p_stale_minutes: 30,
        p_limit: 200,
      });
    });
  });

  // ==================== timeoutStuckRecords ====================

  describe('timeoutStuckRecords', () => {
    it('should return 0 when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.timeoutStuckRecords(30);

      expect(result).toBe(0);
      expect(mockSupabaseClient.rpc).not.toHaveBeenCalled();
    });

    it('should mark stuck records via stage-attribution RPC', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      mockSupabaseClient.rpc.mockResolvedValue({ data: 4, error: null });

      const result = await repository.timeoutStuckRecords(30);

      expect(result).toBe(4);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledWith('timeout_stuck_records', {
        p_stuck_minutes: 30,
        p_limit: 500,
      });
    });

    it('should loop batches until a batch returns less than the limit', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      mockSupabaseClient.rpc
        .mockResolvedValueOnce({ data: 500, error: null })
        .mockResolvedValueOnce({ data: 12, error: null });

      const result = await repository.timeoutStuckRecords(30);

      expect(result).toBe(512);
      expect(mockSupabaseClient.rpc).toHaveBeenCalledTimes(2);
    });

    it('should return 0 (not throw) on RPC error', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      mockSupabaseClient.rpc.mockRejectedValue(new Error('DB error'));

      await expect(repository.timeoutStuckRecords(30)).resolves.toBe(0);
    });
  });

  // ==================== markSupersededProcessingRecords ====================

  describe('markSupersededProcessingRecords', () => {
    it('should return 0 when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      const result = await repository.markSupersededProcessingRecords({
        currentMessageId: 'batch-new',
        replacementMessageId: 'batch-new',
        chatId: 'chat-1',
        receivedAt: 1700000000000,
        messagePreview: 'hello',
      });

      expect(result).toBe(0);
      expect(mockSupabaseClient.from).not.toHaveBeenCalled();
    });

    it('should mark stale processing siblings as superseded by the replacement batch', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const updateResult = makeQueryMock({
        data: [{ message_id: 'batch-old-1' }, { message_id: 'batch-old-2' }],
        error: null,
      });
      mockSupabaseClient.from.mockReturnValue(updateResult);

      const result = await repository.markSupersededProcessingRecords({
        currentMessageId: 'batch-new',
        replacementMessageId: 'batch-new',
        chatId: 'chat-1',
        receivedAt: 1700000000000,
        messagePreview: 'hello',
      });

      expect(result).toBe(2);
      expect(mockSupabaseClient.from).toHaveBeenCalledWith('message_processing_records');
      expect(updateResult.update).toHaveBeenCalledWith({
        status: 'timeout',
        error: '发布/重试中断遗留记录，已由 batch-new 补处理成功',
        batch_id: 'batch-new',
      });
      expect(updateResult.eq).toHaveBeenCalledWith('status', 'processing');
      expect(updateResult.eq).toHaveBeenCalledWith('chat_id', 'chat-1');
      expect(updateResult.eq).toHaveBeenCalledWith(
        'received_at',
        new Date(1700000000000).toISOString(),
      );
      expect(updateResult.eq).toHaveBeenCalledWith('message_preview', 'hello');
      expect(updateResult.neq).toHaveBeenCalledWith('message_id', 'batch-new');
      expect(updateResult.select).toHaveBeenCalledWith('message_id');
    });
  });

  // ==================== clearAllRecords ====================

  describe('clearAllRecords', () => {
    it('should skip when supabase is not available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(false);

      await repository.clearAllRecords();

      expect(mockSupabaseClient.from).not.toHaveBeenCalled();
    });

    it('should delete all records when supabase is available', async () => {
      mockSupabaseService.isClientInitialized.mockReturnValue(true);

      const deleteResult = makeQueryMock({ data: null, error: null });
      mockSupabaseClient.from.mockReturnValue(deleteResult);

      await expect(repository.clearAllRecords()).resolves.not.toThrow();

      expect(mockSupabaseClient.from).toHaveBeenCalledWith('message_processing_records');
    });
  });
});
