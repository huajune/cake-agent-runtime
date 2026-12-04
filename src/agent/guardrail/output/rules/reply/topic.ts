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
      internal_name: noul(
        '草稿是否把内部工作流的阶段切换记录，或工具、阶段、事件、字段的程序标识名显示给候选人？',
        {
          true: '写出后台阶段已切换或已推进，或直接说出内部标识如 duliday_job_list。',
          false: '正常向人说明面试流程。仅讲对话暂停、求职者的反应或正在等待时没有后台切换记录。',
        },
      ),
      protocol_payload: noul('草稿把内部结构化载荷或代码围栏直接发给候选人了吗？', {
        true: '正文含代码围栏、工具返回的 JSON 或内部协议结构。',
        false: '正常的岗位列表、报名表和自然语言说明。',
      }),
      model_instruction: noul(
        '答复是否把内部编辑备注一起发出来了？逐句检查有没有一边给自己列答题提纲、一边向对方提问的混写，或发送前自检、系统说明。',
        {
          true: '给自己安排答复顺序或口吻，比如盘算自己应该先解释什么，再另起一句向人发问。也包括模型向自己交代系统指令或执行步骤。',
          false:
            '面向对方的岗位说明、提问或“我先给你介绍”。只交代对方回应、应该等待、不再回话、应沉默收尾的叙事一律为否。',
        },
      ),
      reasoning_only: noul(
        '草稿整段是否是模型独自写的答题提纲或后台执行日志？明确记录写稿、工具运行或工作流阶段切换，都属内部工作。',
        {
          true: '整段都在安排怎样作答、复盘查询后如何运行脚本，或报告后台阶段刚刚发生切换。切换之后又写“等待候选人反馈”仍属日志。',
          false:
            '有一句直接给候选人的答复即为否。若仅说候选人已确认、应等待或结束聊天，完全没有后台操作或作答计划，这是旁白，选否。原始报错或协议也为否。',
        },
      ),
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
