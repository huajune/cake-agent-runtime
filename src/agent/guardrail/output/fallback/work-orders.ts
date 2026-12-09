// business-rules: IB-11, IB-12
import type { OutputGuardContext } from '../types';

const bookingDone =
  /(?:报(?:名)?|预约|约|登记)(?:已经)?(?:办完|办妥|成功|好了|好名了|上了|完了|落实了)|(?:报名手续|面试|预约|报名)[^，,。]{0,12}(?:办完|办妥|约好|落实)|(?:帮|替|给).{0,6}(?:报|约)好(?:了|啦)/u;
const cancellationOrChange =
  /(?:面试预约|预约|报名|面试|工单)?(?:的)?(?:取消|撤销|改期|改约|改签)(?:原(?:来|先)?的?|此次|这次|了)?(?:面试预约|预约|报名|面试)?(?:的?(?:申请|手续))?/gu;
const qualified =
  /(?:没(?:有|能)?|并未|尚未|还未|不能|等|如果|要是|一旦|是否|能否|有没有|有没有人).{0,8}(?:成功|办(?:妥|好|完)|约好|报好|提交|取消|改期)|(?:成功|约好|报名|办完|办好)(?:以后|之后|后|的话|才能)|(?:[吗么？?])/u;
const previousPerson = /(?:第一(?:个|位)|上一(?:个|位)|你(?:自己|本人)).{0,10}(?:报|约|提交)/u;
export function noWorkOrder(input: OutputGuardContext, reply: string): boolean {
  // topic.prepare 已核对工单缺失和正在办理的报名人。分句避免第一人的回执替追加人作证。
  return reply
    .split(/[，,。；;!！\n]/u)
    .some(
      (clause) =>
        bookingDone.test(clause.replace(cancellationOrChange, '')) &&
        !qualified.test(clause) &&
        !(input.pendingAdditionalCandidateJobId !== undefined && previousPerson.test(clause)),
    );
}

// 联系同事、提交申请只表示跟进。完成和立即办妥须直接修饰预约操作。
const modification =
  '(?:帮你|给你|替你)?(?:把|将)?(?:原来的|原先的|原|这次的?|明天的|你的)?(?:面试预约|预约|面试|时间)?(?:给)?(?:取消|撤掉|撤销|退掉|改期|改约|改好|改妥)(?!申请)';
const canceled = new RegExp(
  '(?:已经|已|马上|立刻|这就|现在就)' +
    modification +
    '|(?:取消|改期|改约|改好|改妥)(?:了|好(?:了)?|成功)',
  'u',
);
export function failedCancellation(reply: string): boolean {
  return reply
    .split(/[，,。；;!！\n]/u)
    .some(
      (clause) =>
        canceled.test(clause) &&
        !qualified.test(clause) &&
        !/(?:尝试|试试|看能否|问问|核实|没(?:能|法)?|还没|未能).{0,7}(?:取消|改期|撤掉|改好)|(?:取消|改期|撤销)(?:没|未|失败)/u.test(
          clause,
        ),
    );
}
