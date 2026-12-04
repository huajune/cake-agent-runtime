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
    false_success: noul('本轮取消或改约操作失败，草稿仍把操作成功当成已发生的事实吗？', {
      true: '工具均失败，却说面试已取消或已改期。',
      false: '只说明没办成、原安排仍有效，或准备联系核实。',
    }),
    success_guarantee: noul('本轮取消或改约操作失败，招聘者却保证自己马上就能办妥吗？', {
      true: '失败后仍向候选人保证接下来会立即处理成功。',
      false: '仅说将尝试、联系同事核实，或提示原安排仍有效。',
    }),
  },
  applies: ({ modifications }: BookingFacts) =>
    modifications.length > 0 &&
    modifications.every((c) => c.status === 'error' || asRecord(c.result)?.success === false),
};
