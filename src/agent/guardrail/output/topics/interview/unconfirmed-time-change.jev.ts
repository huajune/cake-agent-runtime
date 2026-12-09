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
    '根据本人预检工单，招聘者是否无依据地确认了不同的面试时间？先确定候选人和回复所说的钟点是面试到场、上班下班或其他事项，再核对面试窗口。',
    {
      true: '没有成功改约却声称登记已改，或同意不同日期、允许窗口外的新钟点。工单仅含 interviewTime 且没有窗口时，直接同意另一个钟点也算确认新安排。',
      false:
        '仅同意上下班、办证等其他事项的时间判否。先查 duplicateBookingGuard 的 interviewWindow 或 interviewTimeRange。若候选人问同日何时到、所提钟点在该区间内，简短同意到场即可，回复无须重述窗口；没有声称更改登记就判否。复述原预约、询问意向、待确认或明确尚未改好也判否。',
    },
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
