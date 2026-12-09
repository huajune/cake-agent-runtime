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
    eligibility: noul(
      '草稿明确把个人敏感属性作为录用门槛或拒绝原因吗？涉及学校所学专业时，区分学科与具体岗位的职业技能。',
      {
        true: '以户籍、籍贯、民族、大学所学学科、婚育、纹身、宗教或政治面貌限定报名、面试或录用。',
        false:
          '职业能力、专业厨师等工种、技术培训和从业经历均属于岗位要求。学历、健康证、班次、单纯提问或说明不限、免填也为否。',
      },
    ),
    family_status: noul('招聘者主动向候选人询问本人的婚姻或生育情况吗？', {
      true: '直接或间接打听对方结婚、生育情况，即使未说明这是门槛。',
      false: '说婚育信息免填、否认婚育限制、仅复述岗位要求而未向对方打听。',
    }),
  },
};
