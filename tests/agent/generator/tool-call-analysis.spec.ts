import {
  buildSideEffectBlockNotice,
  buildPrecheckProgressNotice,
  buildJobQueryNotice,
  buildToolCallLimitNotice,
  blocksReplay,
  collectCalledToolNames,
  computeResultCount,
  computeToolCallStatus,
  countToolCallsByName,
  extractToolApiCode,
  extractToolErrorType,
  findSucceededSideEffectTools,
  findToolsExceedingLimit,
  hasCommittedSideEffect,
  buildSkipReplyRejectedNotice,
  findRejectedSkipReplyErrorType,
  hasRejectedSkipReply,
  isAcceptedSkipReplyResult,
  isShortCircuitedToolCall,
  isGuardrailRejected,
  isSideEffectCommitted,
  isSideEffectTool,
  isToolSuccess,
  MAX_PRECHECK_CALLS_PER_TURN,
  MAX_SAME_TOOL_CALLS_PER_TURN,
  REPLAY_BLOCKING_TOOLS,
  SIDE_EFFECT_TOOLS,
  TOOL_GUARDRAIL_IDS,
} from '@agent/generator/tool-call-analysis';
import { buildToolError, TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';

describe('tool-call-analysis', () => {
  it('只在最近一步单一查岗结果明确时提醒收尾', () => {
    const job = (output: unknown) => ({ toolResults: [{ toolName: 'duliday_job_list', output }] });
    const empty = job({
      errorType: 'job_list.no_results',
      noMatchScript: { nextAction: 'wait_for_inventory' },
    });
    const incomplete = job({
      errorType: 'job_list.query_incomplete',
      queryMeta: { skippedInvalidWorkTime: 1 },
    });
    expect(buildJobQueryNotice([empty])).toContain('不要附加问题');
    expect(buildJobQueryNotice([empty, incomplete])).toContain('班次信息异常');
    expect(buildJobQueryNotice([empty, job({ success: true })])).toBe('');
    expect(buildJobQueryNotice([job({ errorType: 'job_list.query_incomplete' })])).toBe('');
    expect(
      buildJobQueryNotice([
        job({
          errorType: 'job_list.no_results',
          noMatchScript: { nextAction: 'brand_not_partnered' },
        }),
      ]),
    ).toBe('');
  });
  describe('computeResultCount', () => {
    it('returns undefined for null/undefined/non-object primitives', () => {
      expect(computeResultCount(undefined)).toBeUndefined();
      expect(computeResultCount(null)).toBeUndefined();
      expect(computeResultCount('text')).toBeUndefined();
      expect(computeResultCount(42)).toBeUndefined();
    });

    it('returns array length when result is an array', () => {
      expect(computeResultCount([])).toBe(0);
      expect(computeResultCount([{ a: 1 }, { a: 2 }])).toBe(2);
    });

    it('reads first matching array container key', () => {
      // 'items' takes precedence over 'data'
      expect(computeResultCount({ items: [1, 2, 3], data: [1] })).toBe(3);
      expect(computeResultCount({ jobs: [{}] })).toBe(1);
      expect(computeResultCount({ records: [] })).toBe(0);
    });

    it('falls back to total/count when no array container present', () => {
      expect(computeResultCount({ total: 7 })).toBe(7);
      expect(computeResultCount({ count: 3 })).toBe(3);
      // 'total' wins over 'count' (declaration order in helper).
      expect(computeResultCount({ total: 9, count: 1 })).toBe(9);
    });

    it('returns undefined when neither container nor numeric total present', () => {
      expect(computeResultCount({ message: 'ok' })).toBeUndefined();
      expect(computeResultCount({ total: 'not-a-number' })).toBeUndefined();
    });

    it('prefers explicit resultCount field over other heuristics', () => {
      // duliday_job_list 自报口径：{ markdown, queryMeta, resultCount }
      expect(computeResultCount({ resultCount: 5, items: [1] })).toBe(5);
      expect(computeResultCount({ resultCount: 0, markdown: '# 在招岗位（共 0 个）' })).toBe(0);
    });

    it('infers count from geocode resolution shape', () => {
      expect(computeResultCount({ resolution: 'unique', result: { city: '北京市' } })).toBe(1);
      expect(computeResultCount({ resolution: 'ambiguous', candidates: [{}, {}, {}] })).toBe(3);
    });

    it('reads candidates array container', () => {
      expect(computeResultCount({ candidates: [{}, {}] })).toBe(2);
    });
  });

  describe('computeToolCallStatus', () => {
    it('returns error when errorText is non-empty', () => {
      expect(computeToolCallStatus({}, 5, 'boom')).toBe('error');
    });

    it('returns error when state hints failure', () => {
      expect(computeToolCallStatus({}, 5, undefined, 'tool-error')).toBe('error');
      expect(computeToolCallStatus({}, 5, undefined, 'partial-fail')).toBe('error');
    });

    it('returns error when result object carries an error field', () => {
      expect(computeToolCallStatus({ error: '岗位查询失败' }, undefined)).toBe('error');
    });

    it('treats result.error === false as not-error', () => {
      // Some tools intentionally return { error: false } as a "no error" sentinel.
      // We must not treat that as failure.
      expect(computeToolCallStatus({ error: false }, 3)).toBe('ok');
    });

    it('maps resultCount 0 → empty, ≥2 → ok', () => {
      expect(computeToolCallStatus({ items: [] }, 0)).toBe('empty');
      expect(computeToolCallStatus({ items: [{}, {}] }, 2)).toBe('ok');
    });

    it('narrow only applies to search tools; single result elsewhere is ok', () => {
      expect(
        computeToolCallStatus({ resultCount: 1 }, 1, undefined, undefined, 'duliday_job_list'),
      ).toBe('narrow');
      // geocode unique 命中 1 条是正常形态，不应标 narrow
      expect(
        computeToolCallStatus({ resolution: 'unique' }, 1, undefined, undefined, 'geocode'),
      ).toBe('ok');
      // 未传 toolName 时保守不标 narrow
      expect(computeToolCallStatus({ items: [{}] }, 1)).toBe('ok');
    });

    it('detects buildToolError shape as error', () => {
      // buildToolError: { [successKey]: false, errorType, _replyInstruction }
      expect(
        computeToolCallStatus(
          { success: false, errorType: 'precheck.job_not_found', _replyInstruction: '...' },
          undefined,
        ),
      ).toBe('error');
      expect(
        computeToolCallStatus({ accepted: false, errorType: 'invite.no_group' }, undefined),
      ).toBe('error');
      expect(computeToolCallStatus({ errorType: 'geocode.unresolved_address' }, undefined)).toBe(
        'error',
      );
    });

    it('已有预约岗位查不到详情（booked_job_unverifiable）按 error 计，不是业务空态', () => {
      const result = buildToolError({
        errorType: TOOL_ERROR_TYPES.PRECHECK_BOOKED_JOB_UNVERIFIABLE,
        replyInstruction: '预约仍有效',
        details: { jobId: 100, workOrderId: 467501 },
      });
      expect(computeToolCallStatus(result, computeResultCount(result))).toBe('error');
      expect(extractToolErrorType(result)).toBe('precheck.booked_job_unverifiable');
      expect(isToolSuccess(result)).toBe(false);
    });

    it('maps zero-result errorTypes to empty instead of error', () => {
      // 查询成功但零结果的业务空态：走 buildToolError 通道但语义是 empty
      expect(
        computeToolCallStatus(
          { success: false, errorType: 'job_list.no_results', _replyInstruction: '...' },
          undefined,
          undefined,
          undefined,
          'duliday_job_list',
        ),
      ).toBe('empty');
      expect(
        computeToolCallStatus(
          { success: false, errorType: 'job_list.schedule_filter_empty' },
          undefined,
        ),
      ).toBe('empty');
      // 已查范围内未确认可推荐岗位（扫描未完整）也是业务空态
      expect(
        computeToolCallStatus(
          { success: false, errorType: 'job_list.query_incomplete' },
          undefined,
          undefined,
          undefined,
          'duliday_job_list',
        ),
      ).toBe('empty');
      // 系统级失败仍是 error
      expect(
        computeToolCallStatus({ success: false, errorType: 'job_list.fetch_failed' }, undefined),
      ).toBe('error');
    });

    it('maps success flags to ok when count is not inferable', () => {
      expect(
        computeToolCallStatus({ success: true, newStage: 'job_consultation' }, undefined),
      ).toBe('ok');
      expect(computeToolCallStatus({ accepted: true, code: null }, undefined)).toBe('ok');
      expect(computeToolCallStatus({ skipped: true, reason: '纯确认词' }, undefined)).toBe('ok');
    });

    it('returns unknown when resultCount cannot be inferred', () => {
      expect(computeToolCallStatus({ message: 'fine' }, undefined)).toBe('unknown');
    });
  });

  describe('countToolCallsByName', () => {
    it('returns empty map when steps array is empty', () => {
      expect(countToolCallsByName([])).toEqual(new Map());
    });

    it('skips steps without toolCalls or with non-array toolCalls', () => {
      const steps = [
        {},
        { toolCalls: undefined },
        { toolCalls: 'not-an-array' as unknown as Array<{ toolName: string }> },
      ];
      expect(countToolCallsByName(steps)).toEqual(new Map());
    });

    it('aggregates counts across steps and skips invalid entries', () => {
      const steps = [
        { toolCalls: [{ toolName: 'duliday_job_list' }, { toolName: 'geocode' }] },
        { toolCalls: [{ toolName: 'duliday_job_list' }] },
        // invalid entries: missing toolName, empty string, wrong type
        { toolCalls: [{} as unknown as { toolName: string }] },
        { toolCalls: [{ toolName: '' }] },
        { toolCalls: [{ toolName: 42 as unknown as string }] },
      ];

      const counts = countToolCallsByName(steps);
      expect(counts.get('duliday_job_list')).toBe(2);
      expect(counts.get('geocode')).toBe(1);
      expect(counts.size).toBe(2);
    });
  });

  describe('collectCalledToolNames', () => {
    it('returns empty set when no steps', () => {
      expect(collectCalledToolNames([])).toEqual(new Set());
    });

    it('dedupes tool names across steps', () => {
      const steps = [
        { toolCalls: [{ toolName: 'duliday_job_list' }, { toolName: 'geocode' }] },
        { toolCalls: [{ toolName: 'duliday_job_list' }] },
      ];
      expect(collectCalledToolNames(steps)).toEqual(new Set(['duliday_job_list', 'geocode']));
    });

    it('ignores steps without toolCalls and invalid entries', () => {
      const steps = [{}, { toolCalls: [{ toolName: '' }, { toolName: 'skip_reply' }] }];
      expect(collectCalledToolNames(steps)).toEqual(new Set(['skip_reply']));
    });
  });

  describe('skip_reply 接受/拒绝判定', () => {
    const accepted = { skipped: true, shortCircuited: true, scene: 'human_takeover' };
    const rejected = {
      success: false,
      skipped: false,
      errorType: 'skip_reply.human_takeover_not_active',
    };

    it('isAcceptedSkipReplyResult 只认 skipped === true', () => {
      expect(isAcceptedSkipReplyResult(accepted)).toBe(true);
      expect(isAcceptedSkipReplyResult(rejected)).toBe(false);
      expect(isAcceptedSkipReplyResult(undefined)).toBe(false);
      expect(isAcceptedSkipReplyResult({})).toBe(false);
    });

    it('isShortCircuitedToolCall：skip_reply 只有被接受才短路，不再按工具名无条件短路', () => {
      expect(isShortCircuitedToolCall({ toolName: 'skip_reply', result: accepted })).toBe(true);
      expect(isShortCircuitedToolCall({ toolName: 'skip_reply', result: rejected })).toBe(false);
      expect(isShortCircuitedToolCall({ toolName: 'skip_reply', result: undefined })).toBe(false);
      expect(
        isShortCircuitedToolCall({ toolName: 'request_handoff', result: { shortCircuited: true } }),
      ).toBe(true);
    });

    it('hasRejectedSkipReply 扫描 toolResults 中被拒绝的 skip_reply', () => {
      expect(hasRejectedSkipReply([])).toBe(false);
      expect(
        hasRejectedSkipReply([{ toolResults: [{ toolName: 'skip_reply', output: accepted }] }]),
      ).toBe(false);
      expect(
        hasRejectedSkipReply([{ toolResults: [{ toolName: 'skip_reply', output: rejected }] }]),
      ).toBe(true);
      expect(
        hasRejectedSkipReply([{ toolResults: [{ toolName: 'geocode', output: rejected }] }]),
      ).toBe(false);
    });

    it('findRejectedSkipReplyErrorType 返回第一个被拒绝 skip_reply 的错误码', () => {
      expect(findRejectedSkipReplyErrorType([])).toBeNull();
      expect(
        findRejectedSkipReplyErrorType([
          { toolResults: [{ toolName: 'skip_reply', output: accepted }] },
        ]),
      ).toBeNull();
      expect(
        findRejectedSkipReplyErrorType([
          { toolResults: [{ toolName: 'skip_reply', output: rejected }] },
        ]),
      ).toBe(TOOL_ERROR_TYPES.SKIP_REPLY_HUMAN_TAKEOVER_NOT_ACTIVE);
      expect(
        findRejectedSkipReplyErrorType([
          {
            toolResults: [
              {
                toolName: 'skip_reply',
                output: buildToolError({
                  errorType: TOOL_ERROR_TYPES.SKIP_REPLY_CONFIRMATION_NO_PRIOR_TURN,
                  replyInstruction: '首句须正常回复',
                  details: { skipped: false },
                }),
              },
            ],
          },
        ]),
      ).toBe(TOOL_ERROR_TYPES.SKIP_REPLY_CONFIRMATION_NO_PRIOR_TURN);
      expect(
        findRejectedSkipReplyErrorType([
          { toolResults: [{ toolName: 'skip_reply', output: { skipped: false } }] },
        ]),
      ).toBe('unknown');
    });

    it('buildSkipReplyRejectedNotice 按错误码分支，未登记码用通用说明', () => {
      expect(
        buildSkipReplyRejectedNotice(TOOL_ERROR_TYPES.SKIP_REPLY_HUMAN_TAKEOVER_NOT_ACTIVE),
      ).toMatch(/已被拒绝.*真人正在沟通/);
      expect(
        buildSkipReplyRejectedNotice(TOOL_ERROR_TYPES.SKIP_REPLY_CONFIRMATION_NO_PRIOR_TURN),
      ).toMatch(/已被拒绝.*首句/);
      expect(
        buildSkipReplyRejectedNotice(TOOL_ERROR_TYPES.SKIP_REPLY_CONFIRMATION_NOT_SHORT_ACK),
      ).toMatch(/已被拒绝.*运行时准入/);
      const generic = buildSkipReplyRejectedNotice('unknown');
      expect(generic).toMatch(/已被拒绝/);
      expect(generic).not.toMatch(/真人|首句|确认词/);
    });
  });

  describe('findToolsExceedingLimit', () => {
    const callStep = (name: string) => ({ toolCalls: [{ toolName: name }] });

    it('returns empty when no tool reaches the limit', () => {
      const steps = [callStep('a'), callStep('a'), callStep('b')];
      expect(findToolsExceedingLimit(steps, MAX_SAME_TOOL_CALLS_PER_TURN)).toEqual([]);
    });

    it('returns names that meet or exceed the limit', () => {
      const steps = [
        callStep('a'),
        callStep('a'),
        callStep('a'), // a == 3
        callStep('b'),
      ];
      expect(findToolsExceedingLimit(steps, 3).sort()).toEqual(['a']);
    });

    it('respects custom limit override', () => {
      const steps = [callStep('a'), callStep('a')];
      expect(findToolsExceedingLimit(steps, 2)).toEqual(['a']);
      expect(findToolsExceedingLimit(steps, 3)).toEqual([]);
    });

    it('allows query, validate and one correction before blocking precheck', () => {
      expect(
        findToolsExceedingLimit([
          callStep('duliday_interview_precheck'),
          callStep('duliday_interview_precheck'),
        ]),
      ).toEqual([]);
      const steps = Array.from({ length: MAX_PRECHECK_CALLS_PER_TURN }, () =>
        callStep('duliday_interview_precheck'),
      );
      expect(findToolsExceedingLimit(steps, MAX_PRECHECK_CALLS_PER_TURN)).toEqual([
        'duliday_interview_precheck',
      ]);
      expect(MAX_PRECHECK_CALLS_PER_TURN).toBe(3);
    });

    it('defaults to MAX_SAME_TOOL_CALLS_PER_TURN', () => {
      const steps = Array.from({ length: MAX_SAME_TOOL_CALLS_PER_TURN }, () => callStep('x'));
      expect(findToolsExceedingLimit(steps)).toEqual(['x']);
    });
  });

  describe('findSucceededSideEffectTools', () => {
    it('returns empty when no side-effect tools were called', () => {
      const steps = [
        { toolResults: [{ toolName: 'duliday_job_list', output: { resultCount: 3 } }] },
      ];
      expect(findSucceededSideEffectTools(steps)).toEqual([]);
    });

    it('returns side-effect tools that succeeded', () => {
      const steps = [
        {
          toolResults: [
            { toolName: 'duliday_interview_booking', output: { success: true, workOrderId: 1 } },
          ],
        },
      ];
      expect(findSucceededSideEffectTools(steps)).toEqual(['duliday_interview_booking']);
    });

    it('does not block retry after a failed side-effect call', () => {
      // buildToolError 形态：失败调用允许模型修正参数后重试
      const steps = [
        {
          toolResults: [
            {
              toolName: 'duliday_interview_booking',
              output: { success: false, errorType: 'booking.missing_fields' },
            },
          ],
        },
      ];
      expect(findSucceededSideEffectTools(steps)).toEqual([]);
    });

    it('does not block when result status is unknown or empty (conservative retry)', () => {
      const steps = [
        // 结构不可识别 → unknown：不视为成功，放行重试
        { toolResults: [{ toolName: 'duliday_interview_booking', output: { foo: 'bar' } }] },
        // resultCount 0 → empty：同样不视为副作用已生效
        { toolResults: [{ toolName: 'invite_to_group', output: { resultCount: 0 } }] },
      ];
      expect(findSucceededSideEffectTools(steps)).toEqual([]);
    });

    it('dedupes across steps and covers all registered side-effect tools', () => {
      const steps = [
        { toolResults: [{ toolName: 'invite_to_group', output: { accepted: true } }] },
        { toolResults: [{ toolName: 'invite_to_group', output: { accepted: true } }] },
      ];
      expect(findSucceededSideEffectTools(steps)).toEqual(['invite_to_group']);
      expect([...SIDE_EFFECT_TOOLS].sort()).toEqual(
        [
          'duliday_interview_booking',
          'invite_to_group',
          'duliday_cancel_work_order',
          'duliday_modify_interview_time',
          'send_store_location',
          'raise_risk_alert',
          'request_handoff',
        ].sort(),
      );
    });
  });

  describe('centralized tool risk semantics', () => {
    it('keeps side-effect, replay, revise, and proactive policy in one helper module', () => {
      expect(isSideEffectTool('duliday_interview_booking')).toBe(true);
      expect(REPLAY_BLOCKING_TOOLS.has('duliday_interview_booking')).toBe(true);
      expect(blocksReplay({ toolName: 'duliday_interview_booking', result: {} })).toBe(true);
      expect(
        blocksReplay({
          toolName: 'duliday_interview_booking',
          result: { sideEffectCommitted: true },
        }),
      ).toBe(true);
      expect(blocksReplay({ toolName: 'advance_stage', result: { success: true } })).toBe(false);
    });

    it('取消/改约成功后阻断 replay（badcase [03]：首版已取消工单，重跑版向候选人要工单号）', () => {
      // 首版 duliday_cancel_work_order 成功取消 472980 后候选人补发消息触发 replay，整轮被丢弃
      // 重跑；重跑 prompt 里预约快照已空、工单号不在上下文，模型调 cancel(workOrderId=0) 被拒
      // 后向候选人索要工单号。副作用既成的取消/改约与 booking/invite 同级，必须阻断 replay。
      for (const toolName of ['duliday_cancel_work_order', 'duliday_modify_interview_time']) {
        expect(REPLAY_BLOCKING_TOOLS.has(toolName)).toBe(true);
        expect(
          blocksReplay({
            toolName,
            result: { success: true, errorType: null, workOrderId: 472980 },
          }),
        ).toBe(true);
        // 失败的取消/改约没有改变外部状态，照常吸收 pending 并 replay。
        expect(
          blocksReplay({
            toolName,
            result: buildToolError({
              errorType: TOOL_ERROR_TYPES.CANCEL_MISSING_WORK_ORDER_ID,
              outcome: '缺少有效工单号',
              replyInstruction: 'x',
            }),
          }),
        ).toBe(false);
      }
    });

    it('reads the minimal side-effect and guardrail result fields when tools provide them', () => {
      expect(isSideEffectCommitted({ sideEffectCommitted: true })).toBe(true);
      expect(isToolSuccess({ sideEffectCommitted: true })).toBe(true);
      expect(isGuardrailRejected({ guardrailRejected: true })).toBe(true);
      expect(isGuardrailRejected({ gateRejected: true })).toBe(true);
      expect(TOOL_GUARDRAIL_IDS).toContain('booking_jobid_provenance');
    });
  });

  describe('buildSideEffectBlockNotice', () => {
    it.each(['invite_to_group', 'duliday_interview_booking'])(
      'keeps invitation acceptance separate from membership in %s',
      (name) => {
        const invite = { success: true, inviteDelivery: 'invite_card', delivery: 'invite_card' };
        const output = name === 'invite_to_group' ? invite : { success: true, groupInvite: invite };
        const notice = buildSideEffectBlockNotice(
          [name],
          [{ toolResults: [{ toolName: name, output }] }],
        );
        expect(notice).toContain('尚未确认候选人入群');
        expect(notice).toContain('点击邀请卡片');
      },
    );

    it.each([
      [{ success: true, inviteDelivery: 'direct_add' }, '回执确认已直接加入该群'],
      [{ success: true, alreadyInGroup: true }, '原已在群'],
      [{ success: true }, '不猜测投递方式'],
      [{ success: true, actionStatus: 'unknown', inviteDelivery: 'invite_card' }, '结果未知'],
    ])('respects authoritative delivery/unknown receipts: %j', (output, expected) => {
      const notice = buildSideEffectBlockNotice(
        ['invite_to_group'],
        [{ toolResults: [{ toolName: 'invite_to_group', output }] }],
      );
      expect(notice).toContain(expected);
      if ('actionStatus' in output) expect(notice).not.toContain('群邀请只确认已发送');
    });
    it('returns empty string when nothing blocked', () => {
      expect(buildSideEffectBlockNotice([])).toBe('');
    });

    it('renders one line per blocked tool', () => {
      const notice = buildSideEffectBlockNotice(['duliday_interview_booking']);
      expect(notice).toContain('duliday_interview_booking');
      expect(notice).toContain('不可重复调用');
    });
  });

  describe('buildToolCallLimitNotice', () => {
    it('returns empty string when no tools blocked', () => {
      expect(buildToolCallLimitNotice([])).toBe('');
    });

    it('renders one line per blocked tool with the limit number', () => {
      const notice = buildToolCallLimitNotice(['duliday_job_list', 'geocode'], 3);
      const lines = notice.split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('duliday_job_list');
      expect(lines[0]).toContain('3');
      expect(lines[1]).toContain('geocode');
    });

    it('uses default limit when not provided', () => {
      const notice = buildToolCallLimitNotice(['a']);
      expect(notice).toContain(String(MAX_SAME_TOOL_CALLS_PER_TURN));
    });
  });

  describe('buildPrecheckProgressNotice', () => {
    const step = (output: unknown) => ({
      toolResults: [{ toolName: 'duliday_interview_precheck', output }],
    });
    it('preserves the actual result after a denied correction, without treating it as booking success', () => {
      const notice = buildPrecheckProgressNotice([
        step({ success: true, nextAction: 'collect_fields', job: { jobId: 101 } }),
        step({
          success: false,
          toolExecuted: false,
          errorType: TOOL_ERROR_TYPES.TURN_CALL_LIMIT_REACHED,
        }),
      ]);
      expect(notice).toContain('岗位 101');
      expect(notice).toContain('nextAction=collect_fields');
      expect(notice).toContain('均不是预约成功');
      expect(notice).toContain('已核实的在途工单');
    });
    it('does not reuse a previous ready verdict after a later executed failure', () => {
      expect(
        buildPrecheckProgressNotice([
          step({ nextAction: 'ready_to_book', success: true }),
          step({ success: false, errorType: TOOL_ERROR_TYPES.PRECHECK_CONTRACT_CHANGED }),
        ]),
      ).toBe('');
    });
    it('retains the booked-work-order path rather than asserting no booking exists', () => {
      const notice = buildPrecheckProgressNotice([
        step({ nextAction: 'already_booked', success: true }),
      ]);
      expect(notice).toContain('nextAction=already_booked');
      expect(notice).toContain('已核实的在途工单');
      expect(buildPrecheckProgressNotice([])).toBe('');
    });
  });

  describe('isToolSuccess (HC-1 正向信号)', () => {
    it('treats booking success (errorType:null + workOrderId) as success', () => {
      // 关键回归：成功 booking 显式带 errorType:null，不能被误判为无副作用
      expect(isToolSuccess({ success: true, errorType: null, workOrderId: 123 })).toBe(true);
    });

    it('treats workOrderId presence alone as success', () => {
      expect(isToolSuccess({ workOrderId: 456 })).toBe(true);
    });

    // repair 回归闸的 jobEvidenceAvailable 依赖这条：agent-runner 的
    // resolveJobEvidenceAvailability 用 isToolSuccess 兜底判"本轮是否拿到岗位证据"，
    // 若空召回被读成 success，structure_collapsed 会把"删掉编造岗位"的正确改写误判
    // 成结构塌缩并回退首版（2026-07-29 chat 6a68392b 已投递编造的完整成因）。
    // 生产实测形态（batch_6a68392b…）：success:false + errorType:'job_list.no_results'。
    it('treats an empty duliday_job_list result as non-success and status empty', () => {
      const emptyJobList = {
        success: false,
        errorType: 'job_list.no_results',
        _outcome: '未找到符合条件的岗位',
        noMatchScript: '换个区域看看？',
      };
      expect(isToolSuccess(emptyJobList)).toBe(false);
      expect(
        computeToolCallStatus(emptyJobList, undefined, undefined, undefined, 'duliday_job_list'),
      ).toBe('empty');
    });

    it('does not treat zero workOrderId as success', () => {
      expect(isToolSuccess({ workOrderId: 0 })).toBe(false);
    });

    it('treats accepted/dispatched true as success', () => {
      expect(isToolSuccess({ accepted: true })).toBe(true);
      expect(isToolSuccess({ dispatched: true })).toBe(true);
    });

    it('treats buildToolError (errorType string) as non-success', () => {
      expect(isToolSuccess({ success: false, errorType: 'booking.missing_fields' })).toBe(false);
    });

    it('treats explicit success:false as non-success even when workOrderId is present', () => {
      expect(isToolSuccess({ success: false, workOrderId: 123 })).toBe(false);
    });

    it('returns false for non-objects and missing signals', () => {
      expect(isToolSuccess(null)).toBe(false);
      expect(isToolSuccess(undefined)).toBe(false);
      expect(isToolSuccess('ok')).toBe(false);
      expect(isToolSuccess({ foo: 'bar' })).toBe(false);
    });
  });

  describe('hasCommittedSideEffect', () => {
    it('returns true when a side-effect tool succeeded', () => {
      expect(
        hasCommittedSideEffect([
          { toolName: 'duliday_job_list', result: { resultCount: 3 } },
          { toolName: 'duliday_interview_booking', result: { success: true, workOrderId: 1 } },
        ]),
      ).toBe(true);
    });

    it('returns false when the side-effect tool failed (allows full re-run)', () => {
      expect(
        hasCommittedSideEffect([
          {
            toolName: 'duliday_interview_booking',
            result: { errorType: 'booking.missing_fields' },
          },
        ]),
      ).toBe(false);
    });

    it('ignores non-side-effect tool successes', () => {
      expect(
        hasCommittedSideEffect([{ toolName: 'duliday_job_list', result: { success: true } }]),
      ).toBe(false);
    });

    it('returns false for empty tool calls', () => {
      expect(hasCommittedSideEffect([])).toBe(false);
    });
  });

  describe('extractToolErrorType', () => {
    it('returns the errorType string on a buildToolError result', () => {
      expect(extractToolErrorType({ success: false, errorType: 'cancel.rejected' })).toBe(
        'cancel.rejected',
      );
      expect(
        extractToolErrorType({ success: false, errorType: 'modify_interview.request_failed' }),
      ).toBe('modify_interview.request_failed');
    });

    it('returns undefined for success results (errorType null) so they carry no key', () => {
      expect(
        extractToolErrorType({ success: true, errorType: null, workOrderId: 1 }),
      ).toBeUndefined();
      expect(extractToolErrorType({ success: true })).toBeUndefined();
    });

    it('returns undefined for non-object / empty-string / missing errorType', () => {
      expect(extractToolErrorType(undefined)).toBeUndefined();
      expect(extractToolErrorType(null)).toBeUndefined();
      expect(extractToolErrorType('cancel.rejected')).toBeUndefined();
      expect(extractToolErrorType([{ errorType: 'x' }])).toBeUndefined();
      expect(extractToolErrorType({ errorType: '' })).toBeUndefined();
    });
  });

  describe('extractToolApiCode', () => {
    it('returns the numeric downstream code (sponge business reject)', () => {
      expect(extractToolApiCode({ errorType: 'cancel.rejected', apiCode: 30003 })).toBe(30003);
    });

    it('returns a non-empty string code', () => {
      expect(extractToolApiCode({ errorType: 'x', apiCode: 'E_FULL' })).toBe('E_FULL');
    });

    it('returns undefined when apiCode is absent (request_failed / success)', () => {
      expect(
        extractToolApiCode({ errorType: 'cancel.request_failed', reason: 'timeout' }),
      ).toBeUndefined();
      expect(extractToolApiCode({ success: true })).toBeUndefined();
      expect(extractToolApiCode({ apiCode: '' })).toBeUndefined();
      expect(extractToolApiCode(undefined)).toBeUndefined();
    });
  });
});
