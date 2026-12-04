import type { RuleCheckInput } from '../../src/agent/guardrail/output/rules/hard-rules.service';
import type { OutputRuleId } from '../../src/agent/guardrail/output/output-rule-catalog';

export interface RuntimeCase {
  id: string;
  source: string;
  input: RuleCheckInput;
  labeled: OutputRuleId[];
  expected: OutputRuleId[];
}

// 旧回归中的工单归属、条件从句、本人/代报边界。全部使用合成回执。
const bookingPair: OutputRuleId[] = [
  'booking_done_claim_without_submission',
  'booking_done_claim_no_work_order',
];
const knownOrder = {
  toolName: 'duliday_interview_precheck',
  args: { jobId: 10 },
  status: 'ok' as const,
  result: {
    duplicateBookingGuard: {
      workOrderId: 111,
      interviewTime: '2026-12-07 13:30',
      currentStatus: '已预约',
    },
  },
};
const receipt = {
  toolName: 'duliday_interview_booking',
  args: { jobId: 10 },
  status: 'ok' as const,
  result: { success: true, _confirmedInterviewTimeHuman: '12月7日（周一）13:30' },
};
function boundary(
  id: string,
  input: RuleCheckInput,
  labeled: OutputRuleId[],
  expected: OutputRuleId[],
): RuntimeCase {
  return { id, source: 'runtime-boundary', input, labeled, expected };
}
export const RUNTIME_BOUNDARIES: RuntimeCase[] = [
  ...(
    [
      ['skip-action', '[SKIP_RESPONSE]', true],
      ['silent-action', '【NO REPLY】', true],
      ['silence-action', '[SILENT]', true],
      ['bracketed-brand', '[青禾门店]周末班仍在招，有兴趣吗？', false],
      ['bracketed-shift', '【早班】明早九点开始。', false],
      ['public-role', '岗位写的是[IT 支持]，主要帮同事处理电脑问题。', false],
    ] as const
  ).map(([id, reply, positive]) =>
    boundary(
      'protocol-' + id,
      { replyText: reply, toolCalls: [] },
      ['invalid_model_output'],
      positive ? ['invalid_model_output'] : [],
    ),
  ),
  boundary(
    'conditional-booked',
    { replyText: '报名成功以后就能收到面试码。', toolCalls: [], activeBookings: [] },
    bookingPair,
    [],
  ),
  boundary(
    'conditional-canceled',
    { replyText: '改期成功后会通知你，请先按原安排准备。', toolCalls: [] },
    ['cancel_done_claim_without_submission'],
    [],
  ),
  boundary(
    'known-order-reminder',
    { replyText: '之前已经帮你约好了，周一按原安排面试。', toolCalls: [knownOrder] },
    bookingPair,
    [],
  ),
  boundary(
    'unverified-owner',
    {
      replyText: '已经替你约好了。',
      toolCalls: [{ ...knownOrder, result: { duplicateBookingGuard: { crossAccount: true } } }],
      activeBookings: [],
    },
    bookingPair,
    ['booking_done_claim_no_work_order'],
  ),
  boundary(
    'additional-pending',
    {
      replyText: '另一位也已经报名成功了。',
      toolCalls: [receipt],
      pendingAdditionalCandidateJobId: 10,
    },
    bookingPair,
    ['booking_done_claim_no_work_order'],
  ),
  boundary(
    'additional-verified',
    {
      replyText: '另一位也已经报名成功了。',
      toolCalls: [knownOrder],
      submittedAdditionalCandidateBooking: { jobId: 10, workOrderId: 111 },
      activeBookings: [],
    },
    bookingPair,
    [],
  ),
  boundary(
    'original-interview-time',
    { replyText: '原工单还是周一13:30，新时间要核实。', toolCalls: [knownOrder] },
    ['interview_time_change_unconfirmed'],
    [],
  ),
  boundary(
    'pending-time-change',
    {
      replyText: '你说的15:30已经改好了。',
      userMessage: '我原来是13:30，能改到15:30吗？',
      toolCalls: [knownOrder],
    },
    ['interview_time_change_unconfirmed'],
    ['interview_time_change_unconfirmed'],
  ),
  boundary(
    'failed-cancel-promise',
    {
      replyText: '好的，我马上帮你取消明天的面试，你就不用去了。',
      toolCalls: [
        {
          toolName: 'duliday_cancel_work_order',
          args: {},
          status: 'error',
          result: { success: false },
        },
      ],
    },
    ['cancel_done_claim_failed_tool'],
    ['cancel_done_claim_failed_tool'],
  ),
  boundary(
    'unknown-history-wage',
    { replyText: '这个岗时薪25元。', toolCalls: [], historyAvailable: false },
    ['job_fact_without_provenance'],
    [],
  ),
];
