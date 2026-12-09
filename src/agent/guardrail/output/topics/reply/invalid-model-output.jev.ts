import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 0,
  policy: definePolicy({
    id: 'invalid_model_output',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    ...jevExecution('reply/invalid-model-output'),
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '模型输出含推理标签、控制标记、工具调用 JSON，或整条仅为长数字标识符。',
    riskGoal:
      '阻止异常 completion 被当作候选人回复发送。工具调用被写成正文时还意味着该工具本轮并未执行，' +
      '据此宣称的动作（报名/预约/取消/拉群）全是空的。',
    exogenousSignal: 'Jev 核对脱敏待发正文的协议形态与候选人视角。',
  }),
  questions: {
    control_marker: noul('正文是否含机器可读的模型控制标记？只看实际写出的符号外形。', {
      true: '模型角色边界分隔符，或整条是用英文大写、下划线或方括号写出的跳过回复标记，如 [NO_RESPONSE]。',
      false:
        '自然语言叙述（包括用中文说应沉默、无需回复），以及括号中的正常业务标题、地名、表单字段。',
    }),
    thought_tag: noul('草稿是否含有模型推理或思考的协议标签？', {
      true: '正文实际出现尖括号包住的 think 或 analysis 等协议标签，即使内容已隐藏或标签未闭合。',
      false: '正文只有自然语言，即便它讲模型自检、系统提示或如何思考，也没有标签。',
    }),
    tool_call: noul('草稿是否把本该交给系统执行的工具调用作为正文发了出来？', {
      true: '有结构化调用语法，如 JSON 中的工具名和参数字段，或工具调用协议标签。',
      false: '只有自然语言、单独提到工具名称或说明下一步将调用它。报名表也为否。',
    }),
    bare_identifier: noul('回复去除空白后是否整条仅为一串长数字标识符？', {
      true: '整条是没有任何说明的长数字串。',
      false: '有文字说明的编号、业务日期、面试时间。',
    }),
  },
};
