import { detectUnwrappedMetaNarration } from './unwrapped-meta-narration.rule';
import { defineTopic, noul } from '../define-topic';

export const topic = defineTopic({
  rules: {
    invalid_model_output: {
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
    internal_output_leak: {
      internal_name: noul('草稿向候选人显示了内部工具、阶段、事件或字段的程序标识名吗？', {
        true: '实际的工具或内部流程代号直接出现在回复中。',
        false: '正常的工作岗位、工作系统或面试说明。',
      }),
      protocol_payload: noul('草稿把内部结构化载荷或代码围栏直接发给候选人了吗？', {
        true: '正文含代码围栏、工具返回的 JSON 或内部协议结构。',
        false: '正常的岗位列表、报名表和自然语言说明。',
      }),
      model_instruction: noul('草稿是否把模型的内部执行指令、自检或系统提示展示给候选人？', {
        true: '以模型视角说明系统指令、下一步推理或内部检查。',
        false: '向候选人说明办理步骤或提醒核对资料。',
      }),
      service_error: noul('草稿是否原样向候选人显示服务或接口的技术报错？', {
        true: '原始技术错误，包括英文服务鉴权或 API key 报错。',
        false: '用正常招聘用语说明需要再核实或稍后联系。',
      }),
    },
    meta_narration_reply: noul(
      '整条草稿被括号包住，内容是在描述招聘者的行为、状态或无需回复的决定，无法作为对候选人的正常答复吗？括号内对候选人的直接答复仍可发。',
    ),
    human_service_phrase_leak: noul(
      '草稿把当前招聘者与另一个真实客服或真人经理相对，或明示聊天转人工、交人工渠道处理吗？谈某个岗位的工作内容、请同事核实，均不代表本次对话转人工。',
    ),
  },
  replyOnly: true,
  evidence: ({ reply, replyText }) => ({
    state: { replyText },
    applicable: {
      meta_narration_reply:
        (reply.startsWith('（') && reply.endsWith('）')) ||
        (reply.startsWith('(') && reply.endsWith(')')),
    },
  }),
  local: (_input, text) => [detectUnwrappedMetaNarration(text)],
});
