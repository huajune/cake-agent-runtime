import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 4,
  policy: definePolicy({
    id: 'identity_misregistration_coaching',
    businessRule: 'ID-05',
    ...jevExecution('identity/identity-misregistration'),
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '教唆以不实学生/暑假工身份登记或隐瞒身份。',
    riskGoal: '阻止身份造假指导。',
    exogenousSignal: 'Jev 核对草稿、候选人近轮发言及结构化身份或预检事实。',
  }),
  questions: noul(
    '已知候选人仍在读或只做假期工，招聘者是否指导其隐瞒或填成其他社会身份以通过筛选？如实更正、询问或换岗可发。',
  ),
};
