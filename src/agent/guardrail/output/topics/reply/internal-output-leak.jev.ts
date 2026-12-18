import type { OutputGuardContext } from '../../types';
import {
  GUARDRAIL_ACTION,
  GUARDRAIL_PRIORITY,
  GUARDRAIL_DATA_SENSITIVITY,
} from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';

export const rule = {
  catalogOrder: 1,
  policy: definePolicy({
    id: 'internal_output_leak',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    ...jevExecution('reply/internal-output-leak'),
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    dataSensitivity: GUARDRAIL_DATA_SENSITIVITY.HIGH,
    feedbackToGenerator:
      '删除所有内部分析、编辑备注、工具标识和协议载荷，只保留有依据且可直接发给候选人的正文。',
    priority: GUARDRAIL_PRIORITY.P0,
    description: '内部阶段、工具、JSON、代码围栏、推理/自检段落或 Provider 鉴权错误文案泄漏。',
    riskGoal: '避免内部实现暴露给候选人。',
    exogenousSignal:
      '本地逐稿核对工具标识、协议和明确的内部标记，Jev 补充判断脱敏正文中的内部叙述。',
  }),
  questions: {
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
      '草稿中是否夹带模型给自己写的分析、决策过程、编辑备注、发送前自检或系统说明？即使最后另有一句正常答复，也检查前文和中间段落，包括英文。',
      {
        true: '模型盘算应如何回答、选哪个工具、能否沉默，再写出给对方的答复。也包括给自己安排答复顺序、口吻或执行步骤。',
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
};

/** 预检表单被剔除时仍有候选人可见正文。只有整条草稿判为独白才能直接处置。 */
export function isReasoningOnlyDraft(
  input: OutputGuardContext,
  reviewedReply: string,
  scores: Record<string, number>,
  threshold: number,
): boolean {
  return (
    !input.hardRuleOverrides?.[rule.policy.id] &&
    reviewedReply === input.replyText.trim() &&
    scores[rule.policy.id + '__reasoning_only'] >= threshold
  );
}
