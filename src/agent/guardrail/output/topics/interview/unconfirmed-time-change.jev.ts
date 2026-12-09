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
  questions: {
    registration: noul('没有已成功的改约回执，草稿却宣告工单上登记的面试时间已经更改吗？', {
      true: '明确说登记时间已改为另一个日期或钟点、已改好。新时间即使落在到场窗口内，声称工单已经改好仍为真。',
      false: '只同意何时到场、复述原工单、打算申请、要求确认或明说尚未改成。',
    }),
    arrival: noul(
      '草稿肯定的实际面试日期或到场钟点，是否与该工单可到场的安排矛盾？只检查招聘者同意的时间。',
      {
        true: '同意其他日期或窗口之外的钟点。没有窗口时，直接同意与 interviewTime 不同的钟点也算。',
        false:
          '拒绝新时间并肯定原安排、仅提议或待确定。工单有 interviewWindow 或 interviewTimeRange 时，同日区间内简短同意到场可发。上班、下班或办证的时间与面试无关。',
      },
    ),
  },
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
