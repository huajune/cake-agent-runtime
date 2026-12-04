import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { InterviewFacts } from './topic';

export const rule = {
  catalogOrder: 9,
  policy: definePolicy({
    id: 'online_interview_location_claim',
    businessRule: 'IB-06',
    ...jevExecution('interview/online-interview-location'),
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '线上面试回执却引导候选人到店面试。',
    riskGoal: '避免候选人因面试形式错配白跑。',
    exogenousSignal: 'Jev 核对草稿与本轮工具、按岗位归属的会话事实和历史查询。',
  }),
  questions: noul(
    '本轮定位回执确认是线上面试，草稿却把门店当成本轮面试目的地或要求赴店吗？工作地址、明确免到店或下一轮另行通知均可发。',
    {
      true: '回执的 destination 是 interview，已明确本轮为视频或电话面试。草稿仍告知面试地址、提供面试导航或要求到店。',
      false: '介绍工作地址、明确本轮免到店，或区分线上首轮与待通知的下一轮。',
    },
  ),
  applies: ({ hasLocationCall }: InterviewFacts) => hasLocationCall,
};
