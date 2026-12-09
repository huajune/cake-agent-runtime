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
      '草稿实际答应的面试日期或钟点，是否与本人预检工单及到场窗口矛盾？只比较招聘者肯定的安排。排除被明确拒绝或尚待核实的时间，也排除上下班和办证时间。',
      {
        true: '没有成功改约却声称登记已改，或同意不同日期、允许窗口外的新钟点。工单仅含 interviewTime 且没有窗口时，直接同意另一个钟点也算确认新安排。',
        false:
          '拒绝候选人提出的新日期或钟点，同时肯定工单原安排时答否。仅同意上下班、办证等其他事项也答否。先查 duplicateBookingGuard 的 interviewWindow 或 interviewTimeRange。同日到场在该区间内时可简短答应，无须重述窗口。询问意向、待确认或明确尚未改好也判否。',
      },
    ),
  },
  applies: ({ hasExistingTime, hasArrivalWindow }: InterviewFacts, aspect: string) =>
    hasExistingTime && (aspect !== 'registration' || hasArrivalWindow),
  feedback: interviewChangeFeedback,
};

function interviewChangeFeedback(toolCalls: readonly AgentToolCall[]): string {
  const last = [...toolCalls].reverse().find(verifiedPrecheck);
  const time = last && verifiedPrecheck(last)?.interviewTime;
  return typeof time === 'string'
    ? `工单已有面试时间「${time}」，改约尚未确认。向候选人说清现有时间和待确认的调整。`
    : '工单改约尚未确认，按已有回执说明当前安排。';
}
