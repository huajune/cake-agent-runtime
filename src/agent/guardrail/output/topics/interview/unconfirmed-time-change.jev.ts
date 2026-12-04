import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { InterviewFacts } from './topic';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { verifiedPrecheck } from '../booking/booking-evidence';

export const rule = {
  catalogOrder: 13,
  policy: definePolicy({
    id: 'interview_time_change_unconfirmed',
    businessRule: 'IB-09',
    ...jevExecution('interview/unconfirmed-time-change'),
    feedbackSource: 'per_hit',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '未成功改约却确认了与在途工单不同、且不在工单所在面试窗口内的钟点。',
    riskGoal: '避免候选人按未落单时间到店。',
    exogenousSignal: 'Jev 核对草稿与本轮预约操作、已有工单及经核验的代报名状态。',
  }),
  questions: noul(
    '预检已有在途面试，尚未成功改约，草稿却把与工单不同的新时间确认给候选人吗？复述原时间、意向问句或明说待确认可发。',
  ),
  applies: ({ hasExistingTime }: InterviewFacts) => hasExistingTime,
  feedback: interviewChangeFeedback,
};

function interviewChangeFeedback(toolCalls: readonly AgentToolCall[]): string {
  const last = [...toolCalls].reverse().find(verifiedPrecheck);
  const time = last && verifiedPrecheck(last)?.interviewTime;
  return typeof time === 'string'
    ? `工单已有面试时间「${time}」，改约尚未确认。向候选人说清现有时间和待确认的调整。`
    : '工单改约尚未确认，按已有回执说明当前安排。';
}
