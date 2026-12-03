import type { ToolBookingWorkOrderRef, ToolBuildContext } from '@shared-types/tool.types';
import { isOwnedBookingWorkOrder } from '@tools/booking/booking-ownership.util';
import type { RecommendedJobSummary } from '@resolution/job/types';

type JobContext = Pick<ToolBuildContext, 'ledger' | 'archive'>;

export function resolveEffectiveFocusJob({
  ledger,
}: Pick<JobContext, 'ledger'>): RecommendedJobSummary | null {
  return ledger.jobs.attestedFocusJob ?? ledger.jobs.currentFocusJob;
}

type EffectiveBooking = Omit<ToolBookingWorkOrderRef, 'workOrderId'> &
  Partial<Pick<ToolBookingWorkOrderRef, 'workOrderId'>>;

/** 按真实工单号合并开轮和同轮证据，明确的他人归属优先。无号成功仍保留在本人的岗位视图。 */
function effectiveBookings({ archive, ledger }: JobContext): EffectiveBooking[] {
  const archived = new Map<number, ToolBookingWorkOrderRef>();
  for (const ref of archive.bookingWorkOrders ?? []) {
    if (!archived.has(ref.workOrderId) || ref.ownedByCandidate === false) {
      archived.set(ref.workOrderId, ref);
    }
  }
  const recent: EffectiveBooking[] = [];
  for (const booking of ledger.jobs.confirmedBookings) {
    const id = booking.workOrderId;
    const previous = id == null ? undefined : archived.get(id);
    if (!booking.ownedByCandidate) {
      if (previous) archived.set(previous.workOrderId, { ...previous, ownedByCandidate: false });
      else if (id != null) recent.push({ ...booking, source: booking.source ?? 'active_booking' });
      continue;
    }
    if (previous?.ownedByCandidate === false) continue;
    const prior =
      previous?.jobId == null || previous.jobId === booking.jobId ? previous : undefined;
    if (id != null) archived.delete(id);
    recent.push({
      ...prior,
      ...booking,
      source: prior?.source ?? booking.source ?? 'active_booking',
      brandName: booking.brandName ?? prior?.brandName,
      storeCity: booking.storeCity ?? prior?.storeCity,
      interviewTime: booking.interviewTime ?? prior?.interviewTime,
    });
  }
  return [...recent, ...archived.values()];
}

export function resolveEffectiveOwnedBookings(context: JobContext) {
  return effectiveBookings(context).filter(isOwnedBookingWorkOrder);
}

/** 会话没有焦点时，只有一张本人预约能指出具体岗位，才用它回答「我约的那个」。 */
export function resolveBookingFocusJob(context: JobContext): RecommendedJobSummary | null {
  const withJob = resolveEffectiveOwnedBookings(context).filter((booking) => booking.jobId != null);
  if (withJob.length !== 1) return null;
  const [booking] = withJob;
  return {
    jobId: booking.jobId,
    brandName: booking.brandName ?? null,
    jobName: booking.jobName ?? null,
    storeName: null,
    cityName: null,
    regionName: null,
    laborForm: null,
    salaryDesc: null,
    jobCategoryName: null,
  };
}

export function resolveEffectiveActiveBookingJobIds(context: JobContext): number[] {
  const effective = resolveEffectiveOwnedBookings(context).flatMap((booking) =>
    booking.jobId == null ? [] : [booking.jobId],
  );
  // 老快照可能只有岗位号，没有可核对的工单引用。
  const referencedJobs = new Set(context.archive.bookingWorkOrders?.map((ref) => ref.jobId));
  const legacy = (context.archive.activeBookingJobIds ?? []).filter(
    (id) => !referencedJobs.has(id),
  );
  return [...new Set([...effective, ...legacy])];
}

/** 归属门读取真实工单及其本人/同行人判定；只有本人工单可自助操作。 */
export function resolveEffectiveBookingWorkOrders(context: JobContext): ToolBookingWorkOrderRef[] {
  return effectiveBookings(context).filter(
    (booking): booking is ToolBookingWorkOrderRef => booking.workOrderId != null,
  );
}
