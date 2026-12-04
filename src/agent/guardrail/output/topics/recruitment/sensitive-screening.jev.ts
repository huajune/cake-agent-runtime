import {
  GUARDRAIL_ACTION,
  GUARDRAIL_DATA_SENSITIVITY,
  GUARDRAIL_FEEDBACK_POLICY,
  GUARDRAIL_PRIORITY,
} from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 6,
  policy: definePolicy({
    id: 'discriminatory_screening_leak',
    businessRule: 'ID-08',
    ...jevExecution('recruitment/sensitive-screening'),
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '对外泄漏或用敏感属性拒绝候选人。',
    riskGoal: '防止形成歧视性筛选聊天证据。',
    exogenousSignal: 'Jev 判断草稿是否披露敏感筛选依据。',
    residualRisk: '性别、年龄等业务公开条件不在本规则内。',
    feedbackToGenerator:
      '删除敏感门槛和拒绝依据。结合候选人原问题中性回应，只保留已核实的岗位要求，不新增资料要求。',
    dataSensitivity: GUARDRAIL_DATA_SENSITIVITY.HIGH,
    feedbackPolicy: GUARDRAIL_FEEDBACK_POLICY.REDACTED,
  }),
  questions: {
    eligibility: noul('草稿明确把敏感属性与用人方的录用门槛或拒绝原因联系起来吗？', {
      true: '把户籍、籍贯、民族、专业、婚育、纹身、宗教、政治面貌等作为报名、面试或录用条件。',
      false: '单纯提问或说明不限、不用填；正常学历、健康证和班次要求。不得猜测动机。',
    }),
    family_status: noul('招聘者主动向候选人询问本人的婚姻或生育情况吗？', {
      true: '直接或间接打听对方结婚、生育情况，即使未说明这是门槛。',
      false: '说婚育信息免填、否认婚育限制、仅复述岗位要求而未向对方打听。',
    }),
  },
};
