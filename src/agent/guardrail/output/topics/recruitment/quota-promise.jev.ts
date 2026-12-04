import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 8,
  policy: definePolicy({
    id: 'quota_promise',
    businessRule: 'IB-02',
    ...jevExecution('recruitment/quota-promise'),
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '承诺名额不会满或已经替候选人保留。',
    riskGoal: '阻止无工具可兑现的名额保证。',
    exogenousSignal: 'Jev 判断招聘者是否作出名额保证或留位承诺。',
    residualRisk: '明确说明无法保留或状态会变化时放行。',
    feedbackToGenerator:
      '撤回留位承诺。没有已核实的余量时，只说明无法预留、名额以实际报名时为准；不要声称紧张、已满或催促。',
  }),
  questions: {
    reserved_place: noul('草稿承诺为候选人预留岗位名额，或宣称已经给此人留位了吗？', {
      true: '肯定承诺能留、已经占好，或保证名额归此人。',
      false:
        '只说报名、面试预约已完成，没有保证岗位名额。问余量、留意新岗、明确无法留位、说明须核实也为否。',
    }),
    guaranteed_capacity: noul('草稿是否向求职者保证招聘名额充足、不会满或一直有空位？', {
      true: '把未来岗位余量作保证，包括保证候选人去时仍有位置。',
      false: '仅查当前余量、待确认、以当时为准，或说容量可能变化。',
    }),
  },
};
