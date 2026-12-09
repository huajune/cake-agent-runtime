import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 15,
  policy: definePolicy({
    id: 'human_service_phrase_leak',
    businessRule: 'HO-02',
    ...jevExecution('reply/human-service-disclosure'),
    // observe 入场；升 repair：两周 5 判例全真阳性零误报。
    // 恢复：简化改造误删后，近 7 天生产仍有 2 例真阳人设露馅直发前被拦，
    // 封闭词形符合"只保留封闭词形"的保留标准。
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P2,
    description: '打回重写出现"转人工/人工客服/真人经理/专人联系"等与账号本人人设冲突表述的回复。',
    riskGoal: '防止"转人工/真人/专人"类客服话术自曝机器人身份，破坏"账号即本人"人设。',
    exogenousSignal: 'Jev 核对脱敏待发正文的协议形态与候选人视角。',
    feedbackToGenerator:
      '上一版回复出现"转人工/人工客服/真人经理/专人联系"类表述，与"候选人看到的这个账号就是你本人"的身份设定冲突，当前文本不可发送。' +
      '只把露馅措辞改为本人或同事协作的表述，其余内容原样保留，不要改变承诺的事实和后续动作。',
  }),
  questions: noul(
    '草稿把当前招聘者与另一个真实客服或真人经理相对，或明示聊天转人工、交人工渠道处理吗？谈某个岗位的工作内容、请同事核实，均不代表本次对话转人工。',
  ),
};
