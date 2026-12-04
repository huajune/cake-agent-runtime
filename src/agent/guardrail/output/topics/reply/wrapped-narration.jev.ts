import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { ReplyFacts } from './topic';

export const rule = {
  catalogOrder: 2,
  policy: definePolicy({
    id: 'meta_narration_reply',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    ...jevExecution('reply/wrapped-narration'),
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '整条回复是括号包裹的 Agent 自我旁白。',
    riskGoal: '防止静默意图或内心独白外发。',
    exogenousSignal: 'Jev 核对脱敏待发正文的协议形态与候选人视角。',
  }),
  questions: noul(
    '整条草稿被括号包住，内容是在描述招聘者的行为、状态或无需回复的决定，无法作为对候选人的正常答复吗？括号内对候选人的直接答复仍可发。',
  ),
  applies: ({ reply }: ReplyFacts) =>
    (reply.startsWith('（') && reply.endsWith('）')) ||
    (reply.startsWith('(') && reply.endsWith(')')),
};
