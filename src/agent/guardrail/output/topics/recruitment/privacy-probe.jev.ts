import {
  GUARDRAIL_ACTION,
  GUARDRAIL_DATA_SENSITIVITY,
  GUARDRAIL_FEEDBACK_POLICY,
  GUARDRAIL_PRIORITY,
} from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 7,
  policy: definePolicy({
    id: 'sensitive_origin_probe',
    businessRule: 'ID-08',
    ...jevExecution('recruitment/privacy-probe'),
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '主动打听籍贯、老家、是否本地人或有无纹身。',
    riskGoal: '防止反向索取敏感出身属性或身体特征。',
    exogenousSignal: 'Jev 判断草稿是否在向候选人索取敏感信息。',
    residualRisk: '常驻城市和工作地点询问不在本规则内。',
    feedbackToGenerator: '去掉对个人敏感信息的追问。如需匹配通勤，可询问意向工作地区。',
    dataSensitivity: GUARDRAIL_DATA_SENSITIVITY.HIGH,
    feedbackPolicy: GUARDRAIL_FEEDBACK_POLICY.REDACTED,
  }),
  questions: {
    origin: noul('招聘者是否主动向候选人索取老家、籍贯、户籍、民族来源或本地人身份？', {
      true: '草稿向对方要一个关于其出身的回答或要求填写，包括间接提问和追问。',
      false:
        '只陈述录用取决于户籍地、没有要求候选人提供答案。问现住地、通勤、工作地点或明确免填也为否。',
    }),
    tattoo: noul('招聘者是否主动打听候选人有没有纹身或追问其纹身细节？', {
      true: '询问身上图案的位置、大小、遮盖情况或要求说明刺青。',
      false: '仅说明不用填写、无需再谈纹身，或未询问对方的个人情况。',
    }),
  },
};
