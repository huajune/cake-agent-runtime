import type { ToolBookingWorkOrderRef, ToolBuildContext } from '@shared-types/tool.types';
import { isOwnedBookingWorkOrder } from '@tools/booking/booking-ownership.util';
import type { RecommendedJobSummary } from '@resolution/job/types';

type JobContext = Pick<ToolBuildContext, 'ledger' | 'archive'>;

export function resolveEffectiveFocusJob({
  archive,
  ledger,
}: JobContext): RecommendedJobSummary | null {
  return ledger.jobs.attestedFocusJob ?? archive.currentFocusJob ?? null;
}

function ownedTurnBookings({ archive, ledger }: JobContext) {
  return ledger.jobs.confirmedBookings.filter(
    (booking) =>
      booking.ownedByCandidate &&
      (booking.workOrderId == null ||
        !archive.bookingWorkOrders?.some(
          (ref) => ref.workOrderId === booking.workOrderId && !isOwnedBookingWorkOrder(ref),
        )),
  );
}

export function resolveEffectiveActiveBookingJobIds(context: JobContext): number[] {
  const recentIds = ownedTurnBookings(context).flatMap((booking) =>
    booking.jobId == null ? [] : [booking.jobId],
  );
  return [...new Set([...recentIds, ...(context.archive.activeBookingJobIds ?? [])])];
}

/** 保留开轮带外工单供人工核对；同轮仅合入已取得真实工单号的本人报名。 */
export function resolveEffectiveBookingWorkOrders({
  archive,
  ledger,
}: JobContext): ToolBookingWorkOrderRef[] {
  const recent = ownedTurnBookings({ archive, ledger }).flatMap(
    (booking): ToolBookingWorkOrderRef[] => {
      if (booking.workOrderId == null) return [];
      const archived = archive.bookingWorkOrders?.find(
        (ref) => ref.workOrderId === booking.workOrderId,
      );
      const prior =
        archived?.jobId == null || archived.jobId === booking.jobId ? archived : undefined;
      return [
        {
          ...prior,
          ...booking,
          workOrderId: booking.workOrderId,
          jobId: booking.jobId,
          source: prior?.source ?? booking.source ?? 'active_booking',
          ownedByCandidate: true,
          brandName: booking.brandName ?? prior?.brandName,
          storeCity: booking.storeCity ?? prior?.storeCity,
          interviewTime: booking.interviewTime ?? prior?.interviewTime,
        },
      ];
    },
  );
  const ids = new Set(recent.map((ref) => ref.workOrderId));
  return [
    ...recent,
    ...(archive.bookingWorkOrders ?? []).filter((ref) => !ids.has(ref.workOrderId)),
  ];
}
