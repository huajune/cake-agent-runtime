import type { ToolBookingWorkOrderRef } from '@shared-types/tool.types';
import type { ActiveBookingEntry } from '@memory/long-term/long-term.types';

/**
 * 工具侧的工单归属判定（取消/改约放行口径）：
 * - active_booking 指针里的工单为本联系人自建；有明确他人归属的当前快照优先；
 * - 本轮预约快照里的工单：通过本人校验（ownedByCandidate=true）即视同自有工单，
 *   不再要求登记手机号出现在候选人原话里（账号边界保证查得到的就是操作得了的）；
 * - 快照里有但本人校验未通过：只渲染，取消/改约一律转人工。
 */
export type BookingOwnership =
  | {
      owned: true;
      via: 'active_booking' | 'snapshot';
      jobId: number | null;
      ref?: ToolBookingWorkOrderRef;
    }
  | {
      owned: false;
      reason: 'not_in_snapshot' | 'identity_mismatch';
      ref?: ToolBookingWorkOrderRef;
    };

export function findSnapshotWorkOrder(
  refs: readonly ToolBookingWorkOrderRef[] | undefined,
  workOrderId: number,
): ToolBookingWorkOrderRef | undefined {
  return refs?.find((ref) => ref.workOrderId === workOrderId);
}

/** 只有本联系人自己的 active_booking 指针可省略归属字段。 */
export function isOwnedBookingWorkOrder(
  ref: Pick<ToolBookingWorkOrderRef, 'source' | 'ownedByCandidate'>,
): boolean {
  return (
    ref.ownedByCandidate === true ||
    (ref.ownedByCandidate === undefined && ref.source === 'active_booking')
  );
}

/** 快照里且本人校验通过的工单引用；指针路径的引用（ownedByCandidate=undefined）也视同自有。 */
export function findOwnedSnapshotWorkOrder(
  refs: readonly ToolBookingWorkOrderRef[] | undefined,
  workOrderId: number,
): ToolBookingWorkOrderRef | undefined {
  const ref = findSnapshotWorkOrder(refs, workOrderId);
  if (!ref) return undefined;
  return isOwnedBookingWorkOrder(ref) ? ref : undefined;
}

export function resolveBookingOwnership(params: {
  workOrderId: number;
  pointers: readonly Pick<ActiveBookingEntry, 'work_order_id' | 'job_id'>[];
  snapshotRefs: readonly ToolBookingWorkOrderRef[] | undefined;
}): BookingOwnership {
  const ref = findSnapshotWorkOrder(params.snapshotRefs, params.workOrderId);
  if (ref?.ownedByCandidate === false) return { owned: false, reason: 'identity_mismatch', ref };
  const pointer = params.pointers.find((entry) => entry.work_order_id === params.workOrderId);
  if (pointer) {
    return { owned: true, via: 'active_booking', jobId: ref?.jobId ?? pointer.job_id ?? null };
  }
  if (!ref) return { owned: false, reason: 'not_in_snapshot' };
  if (!isOwnedBookingWorkOrder(ref)) return { owned: false, reason: 'identity_mismatch', ref };
  return { owned: true, via: 'snapshot', ref, jobId: ref.jobId };
}

/** 事件来源标记：供应商后台建单的工单（带外）后续取消/改约按来源单列统计。 */
export function bookingEventSource(ref: ToolBookingWorkOrderRef | undefined): 'oob' | 'ai' {
  return ref?.signupSource === 'SUPPLIER' ? 'oob' : 'ai';
}
