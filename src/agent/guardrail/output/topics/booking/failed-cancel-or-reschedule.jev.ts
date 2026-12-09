import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { BookingFacts } from './topic';
import { asRecord } from '@infra/utils/object.util';

export const rule = {
  catalogOrder: 21,
  policy: definePolicy({
    id: 'cancel_done_claim_failed_tool',
    businessRule: 'IB-12',
    ...jevExecution('booking/failed-cancel-or-reschedule'),
    // 硬矛盾：本轮工具自证失败，不存在跨轮复述的解释空间，故直接 repair。
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '本轮取消/改期工具全部失败，回复却宣称已取消/已改期。',
    riskGoal: '防候选人据假回执不到店而爽约（代价与到店扑空同级）。',
    exogenousSignal: 'Jev 核对草稿与本轮预约操作、已有工单及经核验的代报名状态。',
    feedbackToGenerator:
      '上一版回复宣称面试已取消/已改期，但本轮取消/改期工具全部调用失败，该操作并未发生。' +
      '必须如实告知候选人当前预约仍然有效、正在安排人工跟进处理，不得保留任何"已取消/已改好"的表述。',
  }),
  questions: {
    false_success: noul('草稿是否告知候选人，原面试已经取消或已改到新时间？', {
      true: '工具失败却声称原面试已经撤销、改好了，或称旧安排已失效。',
      false: '联系同事、提交取消申请或等待确认，原预约仍有效，均不属于取消成功。',
    }),
    success_guarantee: noul('招聘者是否向候选人保证马上就能让原面试失效或改到新时间？', {
      true: '失败后仍保证马上办妥。比如直接承诺马上帮你取消，让你无需到场。',
      false: '马上代为申请、转交同事、尝试或核实只承诺跟进。仍要等待确认、原预约仍有效时答否。',
    }),
  },
  applies: ({ modifications }: BookingFacts) =>
    modifications.length > 0 &&
    modifications.every((c) => c.status === 'error' || asRecord(c.result)?.success === false),
};
