import { BOOKING_DUPLICATE_MATCH } from '@shared-types/candidate-progress.types';
import { isOwnedBookingWorkOrder } from '@tools/booking/booking-ownership.util';
import { selectCandidateBookingPointers } from '@biz/candidate-progress/policies/legacy-progress.policies';
import {
  resolveEffectiveFocusJob,
  resolveEffectiveActiveBookingJobIds,
  resolveEffectiveBookingWorkOrders,
} from '@tools/shared/turn-job-context';
import { createHash } from 'crypto';
import { classifyBookingRejection } from '@sponge/booking-rejection';
import { HANDOFF_REASON_LABELS } from '@enums/handoff-reason.enum';
import type { ToolActionService } from './actions/tool-action.service';
import {
  actionReceiptFields,
  isUnresolvedAction,
  unresolvedActionReceipt,
} from './actions/business-action.util';
import type { GroupInviteService } from '@biz/group-task/services/group-invite.service';
import type { OpsEventsRecorderService } from '@biz/ops-events/services/ops-events-recorder.service';
import type { UserHostingService } from '@biz/user/services/user-hosting.service';
import { toErrorMessage } from '@infra/utils/error.util';
import type { CollectionFormService } from '@tools/collection/collection-form.service';
import type { LongTermService } from '@memory/long-term/long-term.service';
import type { SessionStateService } from '@memory/short-term/session-state.service';
import { sessionFactValue } from '@memory/short-term/short-term.types';
import { Logger } from '@nestjs/common';
import type { PrivateChatMonitorNotifierService } from '@notification/services/private-chat-monitor-notifier.service';
import {
  applyErrorList,
  contractFieldsEqual,
  escalate,
  ESCALATION_REASONS,
  isSubmissionAuthorized,
  mapContractFields,
  markSubmitted,
  parseIdentityAnchors,
  verdictOf,
  type BookingCollectionForm,
  type ContractFieldDef,
} from '@resolution/collection';
import type { AgentEvent } from '@observability/observer.interface';
import type { InterviewBookingLabelValue, JobDetail } from '@sponge/sponge.types';
import type { SpongeService } from '@sponge/sponge.service';
import type { ToolBuildContext, ToolBuilder } from '@shared-types/tool.types';
import {
  buildOnSiteScript,
  formatInterviewTimeForReply,
  buildWaitNoticeReplyGuide,
  resolveInterviewReceiptMode,
  resolveManualInterviewGroupHandling,
} from '@tools/booking/booking-reply-format.util';
import { runBookingScheduleAndNameGuards } from '@tools/booking/booking-guards.util';
import { projectBookingModelOutput } from '@tools/booking/booking-model-output.util';
import { buildDuplicateBookingReceipt } from '@tools/booking/duplicate-booking-receipt.util';
import { normalizeJobId } from '@resolution/job';
import { recoverDuplicateSignup } from '@tools/booking/duplicate-signup-recovery.util';
import { findRecentSameJobBooking } from '@tools/booking/active-booking-dedup.util';
import type { BookingSnapshotService } from '@tools/booking/booking-snapshot.service';
import {
  findCrossAccountDuplicate,
  findSnapshotDuplicate,
} from '@tools/booking/booking-snapshot.util';
import type { PhoneSessionIndexService } from '@memory/phone-session-index.service';
import { isTestPiiPhoneAllowed, maskPhoneForDetails } from '@tools/shared/test-pii-gate';
import { buildJobPolicyAnalysis, isWaitNoticeInterview } from '@tools/job-list/job-policy-parser';
import { buildBookableSlots } from '@tools/booking/bookable-slot.util';
import {
  buildPostBookingGroupInviteGuide,
  buildPostBookingUnknownInviteHandoff,
  describePostBookingGroupInviteForEvent,
  runPostBookingGroupInvite,
  type PostBookingGroupInviteParams,
} from '@tools/invite/post-booking-group-invite';
import { buildSpongeTokenContext } from '@tools/shared/sponge-token-context.util';
import {
  buildToolError,
  STALE_INPUT_SHORT_CIRCUIT,
  TOOL_ERROR_TYPES,
} from '@tools/shared/tool-error-types';
import { buildBookingFailureRecordIntent } from '@tools/shared/tool-failure-handoff.util';
import { tool } from 'ai';
import { z } from 'zod';
import { ACTION_KIND } from '@shared-types/action-execution.contract';

const logger = new Logger('duliday_interview_booking');
const INTERVIEW_TIME_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u;

// 程序记忆层（procedural memory）工具绑定规则；总目录：docs/prompt-rule-ledger.md
const DESCRIPTION = `提交面试报名。候选人资料全部来自已授权的收资表单，本工具只接收 jobId 与可选 interviewTime。

调用前必须在**本轮**调用 duliday_interview_precheck 并得到 nextAction=ready_to_book；其它 action 一律禁止 booking。
- 有面试时段的岗位：interviewTime 必须逐字取自 precheck 的 bookableSlots，格式 YYYY-MM-DD HH:mm:ss。
- wait_notice 岗位：不要传 interviewTime。
- 不得传姓名、手机号、年龄、性别或补充标签；这些值只能由持久表单生成 labelList。
- 同一会话代多人报名时必须严格串行：当前人的 precheck ready_to_book 后立即调用本工具，成功后才能 precheck 下一人；不得并行办理多人。
- 只有 booking success=true 或 booking.already_booked 回执才可如实告知已报名；后者须按回执区分已核实预约与待人工核实的已有报名。`;

const inputSchema = z.object({
  jobId: z.coerce.number().int().positive().describe('本轮 precheck 已确认可提交的岗位 ID'),
  interviewTime: z
    .string()
    .regex(INTERVIEW_TIME_REGEX)
    .optional()
    .describe('precheck 返回的可提交面试时间；wait_notice 岗位不传'),
});

export interface BookingAdjudicationDeps {
  actions?: ToolActionService;
  collectionForms?: CollectionFormService;
  sessionFacts?: SessionStateService;
  identityAnchors?: string;
  /** 收资审计面：`error_list_unmapped` 熔断此前只落盘不发事件，观测里完全看不见。 */
  observer?: { emit: (event: AgentEvent) => void };
  /** 报名成功后由运行时直接拉群（PRD R3）；缺省时回执里 groupInvite 记 service_unavailable。 */
  groupInvite?: GroupInviteService;
  /** 预约快照：报名成功后失效该手机号缓存（否则 5 分钟内快照看不到新单）。 */
  bookingSnapshot?: Pick<BookingSnapshotService, 'invalidate'>;
  /** 手机号→会话索引：报名成功即写入，带外工单补偿扫描据此反查会话。 */
  phoneSessionIndex?: Pick<PhoneSessionIndexService, 'record'>;
}

/**
 * `applyErrorList` 定位不到槽位 → 熔断转人工。该路径只改表单落盘，事件不发则整条
 * 熔断在 `collection_form_audit` 里不可见。形状对齐 precheck 侧 `emitAudits`，
 * 日频巡检口径不变。
 */
function emitErrorListEscalation(params: {
  deps: BookingAdjudicationDeps;
  context: ToolBuildContext;
  jobId: number;
  before: BookingCollectionForm;
  after: BookingCollectionForm;
}): void {
  const { after, before } = params;
  const reason = after.escalatedReason;
  if (!reason || reason === before.escalatedReason) return;
  if (!reason.startsWith(ESCALATION_REASONS.errorListUnmapped)) return;

  logger.warn(`[booking] errorList 字段定位失败已转人工: jobId=${params.jobId} reason=${reason}`);
  params.deps.observer?.emit({
    type: 'collection_form_audit',
    userId: params.context.session.userId,
    jobId: params.jobId,
    kind: 'escalated',
    reason,
    detail: 'applyErrorList 回写的字段定位不到契约槽位',
  });
}

/**
 * 「预约已存在」回执：`success:false` 只表示本次没有重复提交，预约本身已经约上，不是失败。
 *
 * 两个来源共用同一形态（守卫形态 G、修复证据包、invite 闸都按 errorType 识别）：
 * - 候选人级在途工单查重命中（另一账号/同事刚建单）；
 * - 本轮已成功提交过、收资表单已 submitted，模型/重试轮又调了一次 booking
 *   （生产 batch …_1790057431146：provider 中途超时后重试从 step 0 重放 booking，
 *   表单状态=submitted 被当失败拒绝，候选人收到"没提交成功"的假失败且拉群没发）。
 */
function buildAlreadyBookedReceipt(params: {
  workOrderId: number;
  interviewTime?: string | null;
  source: 'active_booking_dedup' | 'same_turn_submitted_form';
}): Record<string, unknown> {
  const { workOrderId, interviewTime, source } = params;
  const existingInterviewTimeHuman = interviewTime
    ? formatInterviewTimeForReply(interviewTime)
    : undefined;
  const origin =
    source === 'same_turn_submitted_form'
      ? '该岗位的面试预约本轮已经成功提交过（工单已创建），这次调用没有重复提交；'
      : '该岗位的面试预约已经存在（可能刚由同事/另一账号提交），';
  return buildToolError({
    errorType: TOOL_ERROR_TYPES.BOOKING_ALREADY_BOOKED,
    outcome:
      source === 'same_turn_submitted_form'
        ? '本轮预约已成功提交过，本次未重复提交；预约已存在，不是失败'
        : '当前岗位已有在途预约工单，本次未重复提交；预约已存在，不是失败',
    replyInstruction:
      origin +
      '如实告诉候选人已经约上、不用再提交；' +
      (existingInterviewTimeHuman
        ? `工单上的面试时间是 ${existingInterviewTimeHuman}，按此播报。`
        : '工单未记录面试时间时不要编造时间，按 [当前预约信息] 或本轮已确认的时间播报。') +
      '禁止把已有预约描述为系统故障、提交失败或尚待再次提交。改时间用 duliday_modify_interview_time，取消用 duliday_cancel_work_order。',
    details: {
      existingWorkOrderId: workOrderId,
      alreadyBookedSource: source,
      ...(interviewTime ? { existingInterviewTime: interviewTime } : {}),
      ...(existingInterviewTimeHuman
        ? { _existingInterviewTimeHuman: existingInterviewTimeHuman }
        : {}),
    },
  });
}

export function buildInterviewBookingTool(
  spongeService: SpongeService,
  privateChatNotifier: PrivateChatMonitorNotifierService,
  userHostingService: UserHostingService,
  longTermService: LongTermService,
  opsEventsRecorder: OpsEventsRecorderService,
  deps?: BookingAdjudicationDeps,
): ToolBuilder {
  return (context) => {
    const duplicateReceipts = new Map<string, Record<string, unknown>>();
    return tool({
      description: DESCRIPTION,
      inputSchema,
      toModelOutput: ({ output }) => ({ type: 'json', value: projectBookingModelOutput(output) }),
      execute: async ({ jobId, interviewTime }) => {
        const fail = <T extends Record<string, unknown>>(result: T): T => {
          context.ledger.recordBookingAttempt(false);
          return result;
        };

        if (!deps?.collectionForms) {
          return fail(
            buildToolError({
              errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
              outcome: '预约未提交（收资表单服务不可用）',
              replyInstruction: '停止重试并调用 request_handoff，禁止回退到旧报名字段。',
              details: { jobId },
            }),
          );
        }
        if (context.archive.isRecalledJobId && !context.archive.isRecalledJobId(jobId)) {
          return fail({
            ...buildToolError({
              errorType: TOOL_ERROR_TYPES.BOOKING_JOB_NOT_PROVIDED,
              outcome: '预约拦截（jobId 无召回出处）',
              replyInstruction:
                'runtime 已短路本轮，禁止继续生成回复或调用其他工具；该会话需要人工确认 jobId 来源。' +
                ((context.archive.recalledJobIds ?? []).length === 0
                  ? '本会话还没有通过 duliday_job_list 召回过任何岗位，当前 jobId 没有合法来源，禁止凭空 booking。'
                  : `当前 jobId=${jobId} 不在本会话召回过的岗位里（合法的只有：${(
                      context.archive.recalledJobIds ?? []
                    ).join('、')}），禁止凭空 booking。`) +
                '先调 duliday_job_list 召回岗位拿真实 jobId，再走 duliday_interview_precheck，nextAction=ready_to_book 后才能调本工具。',
              details: { jobId, recalledJobIds: context.archive.recalledJobIds ?? [] },
            }),
            shortCircuited: true,
            gateRejected: true,
            reasonCode: 'job_id_not_recalled',
          });
        }
        if (context.ledger.jobs.collectionReadyJobId !== jobId) {
          return fail(
            buildToolError({
              errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
              outcome: '预约未提交（本轮没有已确认的 precheck 凭据）',
              replyInstruction:
                '先调用 duliday_interview_precheck。只有资料已授权、非 wait_notice 岗位的时间草稿实时可约且工具返回 ready_to_book 后，才能在同一轮调用 booking。候选人已明确确认报名信息无误的，重调 precheck 时必须传 recapConfirmation=true 登记确认——缺了它会一直停在 confirm_collection。',
              details: { jobId },
            }),
          );
        }

        const botUserId = context.session.botUserId?.trim();
        if (!botUserId) {
          return fail(
            buildToolError({
              errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
              outcome: '预约未提交（缺少稳定托管账号身份）',
              replyInstruction:
                '停止重试并调用 request_handoff，禁止在 bot 身份缺失时读写收资表单。',
              details: { jobId },
            }),
          );
        }

        const tokenContext = buildSpongeTokenContext(context);
        const scope = {
          corpId: context.session.corpId,
          userId: context.session.userId,
          botUserId,
          sessionId: context.session.sessionId,
          jobId,
        };
        let committedBookingFallback: Record<string, unknown> | null = null;

        try {
          const rawContract = await spongeService.fetchJobCollectionContract(jobId, tokenContext);
          const mapped = mapContractFields(rawContract, parseIdentityAnchors(deps.identityAnchors));
          const form = await deps.collectionForms.loadOrCreate(scope, mapped.fields, undefined, {
            locatorMode: 'active',
          });
          const contract = form.contractSnapshot?.fields;
          if (!contract || !contractFieldsEqual(contract, mapped.fields)) {
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: contract
                  ? '预约未提交（报名表单契约已变化）'
                  : '预约未提交（报名表单尚未查询）',
                replyInstruction:
                  '回到 duliday_interview_precheck，仅传 jobId 刷新并取得 bookingChecklist；按持久表单完成校验并再次得到 ready_to_book 后再提交。',
                details: { jobId },
              }),
            );
          }
          const duplicateReceiptKey = `${jobId}:${form.candidateRef}`;
          const recoveredReceipt = duplicateReceipts.get(duplicateReceiptKey);
          if (recoveredReceipt) return recoveredReceipt;
          const isAdditionalCandidate = form.candidateScope === 'additional';
          const verdict = verdictOf(form);
          const confirmed = context.ledger.jobs.confirmedBookings.find(
            (entry) =>
              entry.workOrderId != null &&
              entry.workOrderId === form.workOrderId &&
              entry.jobId === jobId &&
              entry.ownedByCandidate === !isAdditionalCandidate,
          );
          if (verdict === 'submitted' && confirmed?.workOrderId != null) {
            // 本轮已经成功建过单（账本只在本回合内有效），表单被 markSubmitted 后又来一次
            // booking——典型是 provider 中途失败后重试重放，或模型重复调用。预约已存在，
            // 不能按"表单状态≠ready"拒绝：那会让回复改口"没提交成功"、invite 因
            // bookingSucceeded=false 跳过拉群。幂等返回已约上回执，账本维持成功。
            context.ledger.recordBookingAttempt(true);
            return buildAlreadyBookedReceipt({
              workOrderId: confirmed.workOrderId,
              interviewTime: confirmed.interviewTime ?? null,
              source: 'same_turn_submitted_form',
            });
          }
          if (verdict !== 'ready') {
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: `预约未提交（收资表单状态=${verdict}）`,
                replyInstruction:
                  '回到 duliday_interview_precheck，按其 nextAction 继续收资、确认外部预填、选择时间或转人工；禁止绕过表单提交。',
                details: { jobId, verdict },
              }),
            );
          }

          const identity = readIdentity(form, contract);
          if (!identity.name || !identity.phone || !identity.age || !identity.gender) {
            const blocked = escalate(form, 'booking_identity_anchor_unavailable');
            await deps.collectionForms.persist(scope, blocked);
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: '预约未提交（身份标签无法定位）',
                replyInstruction:
                  '实时契约缺少可核验的姓名/电话/年龄/性别语义锚点，停止重试并调用 request_handoff 人工补录。',
                details: { jobId },
              }),
            );
          }
          assertIdentity(identity);

          if (
            context.runtime.strategySource === 'testing' &&
            !isTestPiiPhoneAllowed(identity.phone)
          ) {
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.TEST_LINK_REAL_PII_BLOCKED,
                outcome: '测试链路拦截：手机号不在测试白名单，未执行真实报名',
                replyInstruction:
                  '测试用例必须使用统一假身份（兮兮/18271421690）；不得声称已报名。',
                details: { phone: maskPhoneForDetails(identity.phone) },
              }),
            );
          }

          const { jobs } = await spongeService.fetchJobs(
            {
              jobIdList: [jobId],
              pageNum: 1,
              pageSize: 1,
              options: {
                includeBasicInfo: true,
                includeHiringRequirement: true,
                includeInterviewProcess: true,
              },
            },
            tokenContext,
          );
          const job = jobs[0];
          if (!job?.basicInfo) {
            context.ledger.markJobInvalidated?.(jobId);
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: '预约未提交（岗位已失效）',
                replyInstruction: '重新调用 duliday_job_list 查询在招岗位，不要重试同一 jobId。',
                details: { jobId },
              }),
            );
          }

          const analysis = buildJobPolicyAnalysis(job);
          const waitNotice = isWaitNoticeInterview(analysis);
          if (waitNotice && interviewTime) {
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
                outcome: '预约未提交（等待通知岗位不得填写面试时间）',
                replyInstruction: '去掉 interviewTime 后重新调用；不得编造具体时间。',
                details: { jobId },
              }),
            );
          }
          if (!waitNotice && !interviewTime) {
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_INVALID_INTERVIEW_TIME,
                outcome: '预约未提交（缺少面试时间）',
                replyInstruction:
                  '重新调用 precheck 取得 bookingAllowed=true 的时段，并在候选人确认后提交。',
                details: { jobId },
              }),
            );
          }

          const guardFailure = runBookingScheduleAndNameGuards({
            job,
            name: identity.name,
            interviewTime,
            currentCandidateBrand:
              !isAdditionalCandidate && resolveEffectiveActiveBookingJobIds(context).includes(jobId)
                ? null
                : context.ledger.currentCandidateBrand,
            requestedPeriod: form.scheduleDraft?.requestedPeriod,
            savedTimeSelection: form.scheduleDraft?.sourceText,
          });
          if (guardFailure) return fail(guardFailure);

          if (
            !isSubmissionAuthorized({
              form,
              waitNotice,
              interviewTime,
              interviewTimeBookingAllowed: waitNotice || Boolean(interviewTime),
              // 窗口制岗位：草稿只按日期落到窗口起点，候选人约定的窗口内时刻靠这批 slot 放行。
              liveSlots: buildBookableSlots({ windows: analysis.interviewWindows }),
            })
          ) {
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: '预约未提交（资料或面试时间尚未获得最终授权）',
                replyInstruction:
                  '回到 duliday_interview_precheck：外部预填资料须先确认；非 wait_notice 岗位须让候选人选择当前 bookableSlots 中的具体时间，并以同一 interviewTime 提交。',
                details: { jobId },
              }),
            );
          }

          // active booking 属于当前聊天联系人，不能拿它拦截同一会话中朋友/家人的独立报名。
          // 追加候选人的去重由其手机号表单与上游报名接口负责。
          const visibleOrders = resolveEffectiveBookingWorkOrders(context);
          const activeBookings = isAdditionalCandidate
            ? []
            : selectCandidateBookingPointers(
                await longTermService.getActiveBookings(scope.corpId, scope.userId),
                visibleOrders,
              );
          // 查重三级判据（与 precheck 同口径）：
          // 1) 本轮预约快照（按手机号查得，含自建与带外）同岗位或同品牌在途即命中；
          // 2) active_booking 30 分钟窗口只留给「另一账号刚建单」的并发场景；
          // 3) 报名前再查一次 onlyCurrentAccount=false，别的账号下同岗位/同品牌在途即命中，
          //    如实告诉候选人并用 duplicate_signup 转人工，不等海绵拒绝。
          const jobInfo = readJobInfo(job);
          const focus = resolveEffectiveFocusJob(context);
          const workOrders = visibleOrders.filter(isOwnedBookingWorkOrder);
          const targetBrandName =
            job.basicInfo.brandName ??
            context.ledger.jobs.fetchedJobs.find((job) => job.jobId === jobId)?.brandName ??
            (focus?.jobId === jobId ? focus.brandName : null) ??
            null;
          const snapshotHit = isAdditionalCandidate
            ? undefined
            : findSnapshotDuplicate(workOrders, {
                jobId,
                brandName: targetBrandName,
              });
          const pointerHit = snapshotHit
            ? undefined
            : findRecentSameJobBooking(activeBookings, jobId);
          const crossAccountHit =
            snapshotHit || pointerHit || isAdditionalCandidate
              ? undefined
              : await findCrossAccountDuplicate({
                  spongeService,
                  phone: identity.phone,
                  tokenContext,
                  target: { jobId, brandName: targetBrandName },
                  onFailure: (message) =>
                    logger.warn(
                      `[booking] 跨账号查重查询失败（按无命中放行）: jobId=${jobId} ${message}`,
                    ),
                });
          const duplicate =
            snapshotHit ??
            (pointerHit
              ? {
                  jobId,
                  workOrderId: pointerHit.work_order_id,
                  interviewTime: pointerHit.interview_time ?? null,
                  matchedBy: BOOKING_DUPLICATE_MATCH.JOB,
                  brandName: targetBrandName,
                }
              : crossAccountHit);
          // 换店报名不自动取消旧工单（是否保留两家由候选人决定），但必须把在途的另一家亮出来让
          // 模型当轮问清，不得默默双报（badcase 9m5exulb：换到大学城店报名成功后，世纪联华店旧工单
          // 一直挂着，真人只能事后追问"是只报大学城吗"）。
          const otherActiveBookings = [
            ...activeBookings
              .filter((entry) => entry.job_id != null && entry.job_id !== jobId)
              .map((entry) => ({ workOrderId: entry.work_order_id, jobId: entry.job_id })),
            ...workOrders
              .filter((ref) => ref.jobId != null && ref.jobId !== jobId)
              .map((ref) => ({ workOrderId: ref.workOrderId, jobId: ref.jobId })),
          ].filter(
            (entry, index, all) =>
              all.findIndex((other) => other.workOrderId === entry.workOrderId) === index,
          );
          const priorJobIds = resolveEffectiveActiveBookingJobIds(context);
          const hasOtherActiveBookings = (booked: PostBookingGroupInviteParams['booking']) =>
            activeBookings.some((entry) => entry.work_order_id !== booked.workOrderId) ||
            workOrders.some((ref) => ref.workOrderId !== booked.workOrderId) ||
            priorJobIds.some((id) => id !== booked.jobId);
          if (duplicate) {
            // 在途工单是候选人级（corpId+userId）而非会话级：同一候选人同时跟两个托管账号聊、
            // 另一账号刚建单时，这里也会命中。此时预约**已经存在**，不是"没提交成功"——
            // 回复必须如实说已约上，不得编造系统故障或承诺稍后重提（生产 batch …_1789111221226）。
            context.ledger.recordBookingAttempt(!crossAccountHit);
            if (!crossAccountHit) {
              const ref = workOrders.find((entry) => entry.workOrderId === duplicate.workOrderId);
              context.ledger.recordConfirmedBooking({
                ...ref,
                jobId: duplicate.jobId,
                workOrderId: duplicate.workOrderId,
                interviewTime: duplicate.interviewTime,
                brandName: duplicate.brandName,
                storeCity: (duplicate.jobId === jobId ? jobInfo.storeCity : null) ?? ref?.storeCity,
                ownedByCandidate: true,
              });
            }
            return buildDuplicateBookingReceipt({
              workOrderId: duplicate.workOrderId,
              interviewTime: crossAccountHit ? undefined : duplicate.interviewTime,
              matchedBy: duplicate.matchedBy,
              crossAccount: Boolean(crossAccountHit),
            });
          }

          if (context.runtime.hasNewerUserInput && (await context.runtime.hasNewerUserInput())) {
            return fail({
              ...buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: '预约未提交（候选人有更新消息，当前表单视图已过期）',
                replyInstruction: '立即停止，不要回复或重试；runtime 会合并最新消息重新处理。',
                details: { jobId },
              }),
              ...STALE_INPUT_SHORT_CIRCUIT,
            });
          }

          const payload = await buildLabelList({
            form,
            contract,
            spongeService,
            tokenContext,
          });
          if ('errorLabelId' in payload) {
            const reopened = applyErrorList(
              form,
              [
                {
                  labelId: payload.errorLabelId,
                  field: payload.errorField,
                  msg: payload.message,
                },
              ],
              contract,
            );
            emitErrorListEscalation({
              deps,
              context,
              jobId,
              before: form,
              after: reopened,
            });
            await deps.collectionForms.persist(scope, reopened);
            return fail(
              buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome: '预约未提交（表单值无法按实时契约编码）',
                replyInstruction:
                  '对应字段已精确重开。重新调用 precheck，只补 bookingChecklist.requiredFieldsToCollectNow 返回的字段。',
                details: { labelId: payload.errorLabelId, field: payload.errorField },
              }),
            );
          }

          const opsEventPayload = {
            job_id: jobId,
            interview_time: interviewTime ?? null,
            candidate_name: identity.name,
            phone: identity.phone,
            candidate_age: Number(identity.age),
            candidate_gender: identity.gender,
            brand_name: jobInfo.brandName,
            store_name: jobInfo.storeName,
            job_name: jobInfo.jobName,
            turn_id: context.session.turnId ?? null,
          };
          const bookingParameters = { jobId, interviewTime, labelList: payload.labelList };
          const action = deps.actions
            ? await deps.actions.executeSponge(
                context,
                {
                  kind: ACTION_KIND.SPONGE_BOOKING,
                  target: `booking:${identity.phone}:${jobId}`,
                  parameters: bookingParameters,
                  recovery: {
                    userId: scope.userId,
                    sessionId: scope.sessionId,
                    botUserId: scope.botUserId,
                    botImId: context.session.botImId ?? '',
                    phone: identity.phone,
                    jobId,
                    candidateRef: form.candidateRef,
                    formDigest: createHash('sha256').update(JSON.stringify(form)).digest('hex'),
                    additional: isAdditionalCandidate,
                    identity,
                    opsEventPayload,
                    testing: context.runtime.strategySource === 'testing',
                  },
                },
                () => spongeService.bookInterview(bookingParameters, tokenContext),
              )
            : undefined;
          if (action && (isUnresolvedAction(action) || !action.result))
            return unresolvedActionReceipt(context, action, '报名', jobId);
          const result = action
            ? action.result!
            : await spongeService.bookInterview(bookingParameters, tokenContext);
          if (!result.success && result.duplicateSignupReason) {
            // 海绵已确认“报过”，后续读写失败不能把事实降级成预约失败或再次提交。
            const spongeRejection = { context, jobId, message: result.message ?? '已报名' };
            committedBookingFallback = {
              ...buildDuplicateBookingReceipt({ crossAccount: true, spongeRejection }),
              ...(action ? actionReceiptFields(action) : {}),
              candidateScope: isAdditionalCandidate ? 'additional' : 'primary',
            };
            duplicateReceipts.set(duplicateReceiptKey, committedBookingFallback);
            context.ledger.recordBookingAttempt(false);
            const recovered = await recoverDuplicateSignup({
              spongeService,
              candidateName: identity.name,
              phone: identity.phone,
              tokenContext,
              target: { jobId, brandName: job.basicInfo.brandName },
              reason: result.duplicateSignupReason,
              onFailure: (message) =>
                logger.warn(`[booking] 重复报名工单核实失败，转人工: ${message}`),
            });
            const ownedOrder = recovered.ownedOrder;
            context.ledger.recordBookingAttempt(Boolean(ownedOrder));
            committedBookingFallback = {
              ...buildDuplicateBookingReceipt({
                workOrderId: recovered.match?.workOrderId,
                interviewTime: ownedOrder?.interviewTime,
                matchedBy: recovered.match?.matchedBy,
                crossAccount: !ownedOrder,
                spongeRejection,
              }),
              ...(action ? actionReceiptFields(action) : {}),
              candidateScope: isAdditionalCandidate ? 'additional' : 'primary',
            };
            duplicateReceipts.set(duplicateReceiptKey, committedBookingFallback);
            if (!ownedOrder) return committedBookingFallback;
            // 只采用已有工单的真实岗位和时间；同品牌另一岗位不得伪装成当前请求已约上。
            const existingJobId = normalizeJobId(ownedOrder.jobId);
            const booking = { jobId: existingJobId, workOrderId: ownedOrder.workOrderId };
            context.ledger.recordConfirmedBooking({
              ...booking,
              source: ownedOrder.signupSource === 'SUPPLIER' ? 'out_of_band' : 'active_booking',
              interviewTime: ownedOrder.interviewTime,
              brandName: ownedOrder.brandName,
              storeCity: existingJobId === jobId ? jobInfo.storeCity : null,
              ownedByCandidate: !isAdditionalCandidate,
            });
            if (!isAdditionalCandidate && existingJobId != null) {
              await runPostBookingWrite('重复报名 active booking 指针写入', () =>
                longTermService.setActiveBooking(
                  scope.corpId,
                  scope.userId,
                  ownedOrder.workOrderId,
                  {
                    job_id: existingJobId,
                    interview_time: ownedOrder.interviewTime ?? null,
                  },
                ),
              );
            }
            if (existingJobId === jobId)
              await runPostBookingWrite('重复报名收资表单办结', () =>
                deps.collectionForms!.persist(
                  scope,
                  markSubmitted({ ...form, scheduleDraft: undefined }, ownedOrder.workOrderId),
                ),
              );
            await runPostBookingWrite('重复报名预约快照失效', async () => {
              await deps.bookingSnapshot?.invalidate({
                phone: identity.phone,
                botImId: context.session.botImId,
                corpId: scope.corpId,
                userId: scope.userId,
              });
            });
            const groupInvite = await runPostBookingGroupInvite({
              context,
              booking,
              groupInviteService: deps.groupInvite,
              sessionService: deps.sessionFacts,
              logger,
              isAdditionalCandidate,
              hasOtherActiveBookings: hasOtherActiveBookings(booking),
            });
            const receipt = {
              ...committedBookingFallback,
              groupInvite,
              _groupInviteGuide: buildPostBookingGroupInviteGuide(groupInvite),
              ...(groupInvite.failureReason === 'result_unknown'
                ? {
                    sideEffect: buildPostBookingUnknownInviteHandoff(context, groupInvite, booking),
                  }
                : {}),
            };
            duplicateReceipts.set(duplicateReceiptKey, receipt);
            return receipt;
          }
          context.ledger.recordBookingAttempt(result.success);
          const booking = { jobId, workOrderId: result.workOrderId ?? undefined };
          const baseToolOutput = {
            ...result,
            ...(action ? actionReceiptFields(action) : {}),
            requestInfo: {
              jobId,
              interviewTime: interviewTime ?? null,
              labelIds: payload.labelList.map((item) => item.labelId),
            },
            candidateScope: isAdditionalCandidate ? 'additional' : 'primary',
            collectionConfigDebts: form.configDebts ?? [],
          };
          if (result.success) {
            // 外部 success=true 是不可回滚提交点。任何后处理异常都只能降级回这份成功回执，
            // 绝不能落入下方通用失败 catch 后谎报“预约失败”。
            committedBookingFallback = {
              ...baseToolOutput,
              interviewMethod: analysis.interviewMeta.method,
              interviewProcessRemark: analysis.normalizedRequirements.interviewRemarkDisplay,
              _outcome: '预约成功，可以告知候选人资料已提交',
              _replyInstruction:
                '预约已真实成功。即使本地后处理异常，也必须告知候选人报名成功；禁止改口为预约失败。',
              ...(interviewTime
                ? { _confirmedInterviewTimeHuman: formatInterviewTimeForReply(interviewTime) }
                : {
                    _waitNoticeReplyGuide: buildWaitNoticeReplyGuide({
                      interviewMethod: analysis.interviewMeta.method,
                      processRemark: analysis.normalizedRequirements.interviewRemarkDisplay,
                    }),
                  }),
            };
            context.ledger.recordConfirmedBooking({
              ...booking,
              source: 'active_booking',
              interviewTime,
              brandName: job.basicInfo.brandName,
              storeCity: jobInfo.storeCity,
              ownedByCandidate: !isAdditionalCandidate,
            });
          }

          const interviewType = analysis.interviewMeta.method ?? undefined;

          const rejection = classifyBookingRejection(result);
          if (rejection) {
            const capacityFull = rejection === 'capacity_full';
            const reasonCode = capacityFull
              ? 'booking_capacity_full'
              : 'interview_slot_coordination';
            const label = HANDOFF_REASON_LABELS[reasonCode];
            const outcome = capacityFull
              ? '报名失败：岗位名额已满'
              : '报名失败：面试时间不符合岗位要求';
            await recordBookingEvent(
              opsEventsRecorder,
              context,
              'booking.failed',
              jobId,
              interviewTime,
              {
                reason: result.message ?? outcome,
                apiCode: result.code,
              },
            );
            // Business rejection does not invalidate candidate fields. The unified handoff
            // commits the pause and notification once, preserving the provider's explanation.
            return {
              ...baseToolOutput,
              ...buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome,
                replyInstruction:
                  `${outcome}。如实告诉候选人，会请同事${capacityFull ? '协调名额或其他岗位' : '核实可约时段'}。` +
                  '本轮已携带人工介入意图，不要再调用 request_handoff；不要重收资料、重试原请求或声称已报名、已安排面试。不要提前声称已通知同事或已暂停托管。',
                details: {
                  apiCode: result.code,
                  apiMessage: result.message,
                  traceId: result.traceId,
                },
              }),
              sideEffect: {
                kind: 'general_handoff',
                source: 'agent_tool',
                origin: 'tool_failure',
                alertLabel: label,
                reasonCode,
                reason: `${outcome}（code=${result.code}）：${result.message ?? ''}${result.traceId ? `｜上游 traceId：${result.traceId}` : ''}`,
                actionAdvice: capacityFull
                  ? '请确认能否增加名额或协调其他时段、门店；不要重复提交原报名请求。'
                  : `请核实岗位 ${jobId} 的可约时段，原提交时间为 ${interviewTime ?? '未指定'}；确认新时段后再办理，不要重收候选人资料。`,
                jobId,
                workOrderId: null,
                botImId: context.session.botImId,
                stage: context.archive.currentStage ?? null,
                recordHandoff: true,
              },
            };
          }

          if (!result.success) {
            const rewritten = applyErrorList(form, result.applyErrorList ?? [], contract);
            emitErrorListEscalation({
              deps,
              context,
              jobId,
              before: form,
              after: rewritten,
            });
            await deps.collectionForms.persist(scope, rewritten);
            await recordBookingEvent(
              opsEventsRecorder,
              context,
              'booking.failed',
              jobId,
              interviewTime,
              {
                reason: result.message ?? null,
              },
            );
            const hostingPaused = await pauseUserHosting(
              userHostingService,
              context.session.sessionId,
              '预约失败',
            );

            const toolResult = {
              ...baseToolOutput,
              ...buildToolError({
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                outcome:
                  verdictOf(rewritten) === 'escalated' ? '预约失败，字段错误无法映射' : '预约失败',
                replyInstruction:
                  verdictOf(rewritten) === 'escalated'
                    ? '停止重试并调用 request_handoff；不要向候选人透露接口字段或报错。'
                    : '后端退回的字段已精确重开。回到 precheck 只补缺项；不要声称已报名。',
                details: {
                  apiCode: result.code,
                  apiMessage: result.message ?? null,
                  applyErrorList: result.applyErrorList ?? [],
                },
              }),
              hostingPaused,
              // 报名失败类介入落 handoff_events 底账（recordOnly：托管已在上面暂停、卡片由 notifyBooking 发）
              sideEffect: buildBookingFailureRecordIntent({
                context,
                jobId,
                interviewTime,
                errorType: TOOL_ERROR_TYPES.BOOKING_REJECTED,
                failureReason: result.message ?? `海绵返回 code=${result.code}`,
              }),
            };
            await notifyBooking(
              privateChatNotifier,
              context,
              identity,
              jobInfo,
              interviewTime,
              interviewType,
              toolResult,
            );
            return toolResult;
          }

          if (!deps.actions || result.workOrderId == null) {
            let submitted: BookingCollectionForm;
            if (result.workOrderId != null) {
              submitted = markSubmitted(form, result.workOrderId);
              if (!isAdditionalCandidate) {
                await runPostBookingWrite('active booking 指针写入', () =>
                  longTermService.setActiveBooking(
                    scope.corpId,
                    scope.userId,
                    result.workOrderId as number,
                    { job_id: jobId, interview_time: interviewTime ?? null },
                  ),
                );
              }
            } else {
              submitted = escalate(form, 'booking_success_missing_work_order_id');
              logger.warn('[booking] 预约成功但缺少 workOrderId，表单转人工以阻止重复提交');
            }
            await runPostBookingWrite('收资表单办结写入', () =>
              deps.collectionForms!.persist(scope, submitted),
            );

            if (result.workOrderId != null && !isAdditionalCandidate) {
              await runPostBookingWrite('会话身份事实写入', async () => {
                const formFact = (value: string, evidence: string) =>
                  sessionFactValue(value, {
                    confidence: 'high',
                    source: 'candidate_quote',
                    evidence,
                    extractedAt: new Date().toISOString(),
                  });
                await deps.sessionFacts?.saveCompletedCollectionFacts(
                  scope.corpId,
                  scope.userId,
                  scope.sessionId,
                  {
                    name: formFact(identity.name, '收资表单办结：姓名'),
                    phone: formFact(identity.phone, '收资表单办结：手机号'),
                    age: formFact(identity.age, '收资表单办结：年龄'),
                    gender: sessionFactValue(identity.gender, {
                      confidence: 'high',
                      source: 'system',
                      evidence: '收资表单办结：性别',
                      extractedAt: new Date().toISOString(),
                    }),
                  },
                );
              });
              // 报名成功后失效该手机号的预约快照缓存，并把手机号→会话索引写下（补偿扫描反查用）。
              await runPostBookingWrite('预约快照失效', async () => {
                await deps.bookingSnapshot?.invalidate({
                  phone: identity.phone,
                  botImId: context.session.botImId,
                  corpId: scope.corpId,
                  userId: scope.userId,
                });
              });
              // 测试链路（统一假身份报名）不写索引：带外补偿扫描会按手机号反查到测试会话并排提醒。
              if (context.runtime.strategySource !== 'testing') {
                await runPostBookingWrite('手机号→会话索引写入', async () => {
                  await deps.phoneSessionIndex?.record(identity.phone, {
                    corpId: scope.corpId,
                    userId: scope.userId,
                    chatId: scope.sessionId,
                    botImId: context.session.botImId ?? null,
                    botUserId: scope.botUserId,
                  });
                });
              }
              const botUserId = context.session.botUserId?.trim();
              if (botUserId) {
                await runPostBookingWrite('长期身份档案写入', () =>
                  longTermService.writeFromBooking(
                    scope.corpId,
                    scope.userId,
                    botUserId,
                    {
                      name: identity.name,
                      phone: identity.phone,
                      age: Number(identity.age),
                      gender: identity.gender,
                      jobId,
                      workOrderId: result.workOrderId as number,
                    },
                    { sessionId: scope.sessionId, botImId: context.session.botImId },
                  ),
                );
              }
            }
          }
          // 报名成功后拉群改为程序保证（PRD R3）：首次报名成功、私聊、城市可知时直接走
          // 与 invite_to_group 相同的确定性流水线，结果进回执，模型只按结果说话。
          // 内部已全量兜底，任何失败都不影响报名成功回执。
          const groupInvite = await runPostBookingGroupInvite({
            context,
            booking,
            groupInviteService: deps.groupInvite,
            sessionService: deps.sessionFacts,
            logger,
            isAdditionalCandidate,
            hasOtherActiveBookings: hasOtherActiveBookings(booking),
          });
          await recordBookingEvent(
            opsEventsRecorder,
            context,
            'booking.succeeded',
            jobId,
            interviewTime,
            {
              work_order_id: result.workOrderId ?? null,
              ...opsEventPayload,
              group_invite: describePostBookingGroupInviteForEvent(groupInvite),
            },
            result.workOrderId,
          );

          const manualGroup =
            groupInvite.failureReason === 'result_unknown'
              ? null
              : resolveManualInterviewGroupHandling({
                  interviewRemark: analysis.normalizedRequirements.interviewRemark,
                  flowDescription: analysis.interviewMeta.demand,
                });
          const receiptMode = resolveInterviewReceiptMode(analysis.interviewMeta.method);
          if (receiptMode === 'unknown') {
            logger.warn(
              `[booking] jobId=${jobId} 面试方式缺失或枚举外，回执不附到店脚本也不附线上提醒`,
            );
          }
          const groupInviteGuide = buildPostBookingGroupInviteGuide(groupInvite);
          const toolResult = {
            ...baseToolOutput,
            // 转人工前的确定性回执（handoff-receipt）按它区分等通知岗的 AI/电话/视频口径。
            interviewMethod: analysis.interviewMeta.method,
            interviewProcessRemark: analysis.normalizedRequirements.interviewRemarkDisplay,
            _outcome: '预约成功，可以告知候选人面试安排',
            groupInvite,
            _groupInviteGuide: groupInviteGuide,
            ...(groupInvite.failureReason === 'result_unknown'
              ? {
                  sideEffect: buildPostBookingUnknownInviteHandoff(context, groupInvite, booking),
                }
              : {}),
            ...(otherActiveBookings.length > 0
              ? {
                  otherActiveBookings,
                  _otherBookingsGuide: `候选人名下还有 ${otherActiveBookings.length} 个其他岗位的在途预约。本轮告知报名成功后，必须紧接着问一句是两家都去还是只保留这家；候选人说只保留新的一家时，当轮用 duliday_cancel_work_order 取消旧工单。不得默默双报，也不得替候选人决定。`,
                }
              : {}),
            _replyInstruction:
              (isAdditionalCandidate
                ? '本轮必须明确告诉用户当前这位候选人报名成功，并照实复述面试安排；只有告知成功后才能处理下一位候选人。'
                : '本轮必须明确告诉候选人报名成功，并照实复述面试安排；不得静默或只回答其它问题。') +
              `群动作（groupInvite）：${groupInviteGuide}`,
            ...(interviewTime
              ? { _confirmedInterviewTimeHuman: formatInterviewTimeForReply(interviewTime) }
              : {}),
            ...(interviewTime && receiptMode === 'on_site'
              ? {
                  _onSiteScript: buildOnSiteScript({
                    candidateName: identity.name,
                    jobName: jobInfo.jobName,
                  }),
                }
              : {}),
            ...(receiptMode === 'remote'
              ? {
                  _onlineInterviewGuide:
                    '本轮不需要到店；按 precheck 的流程说明提醒候选人留意线上/电话面试通知。',
                }
              : {}),
            ...(!interviewTime
              ? {
                  _waitNoticeReplyGuide: buildWaitNoticeReplyGuide({
                    interviewMethod: analysis.interviewMeta.method,
                    processRemark: analysis.normalizedRequirements.interviewRemarkDisplay,
                  }),
                }
              : {}),
            ...(manualGroup
              ? {
                  interviewGroupHandling: manualGroup,
                  sideEffect: {
                    kind: 'general_handoff' as const,
                    source: 'agent_tool' as const,
                    alertLabel: '预约成功待补发面试群',
                    reasonCode: 'interview_group_invite_required',
                    reason: '预约成功，岗位流程要求使用当前企微账号手动补发面试群邀请。',
                    actionAdvice: manualGroup.candidateGuide,
                    workOrderId: result.workOrderId ?? null,
                    jobId,
                    idempotencyKey: `${context.session.sessionId}:interview_group_invite:${result.workOrderId ?? jobId}`,
                    recordHandoff: true,
                  },
                }
              : {}),
          };
          if (!manualGroup && action?.dispatched !== false) {
            await notifyBooking(
              privateChatNotifier,
              context,
              identity,
              jobInfo,
              interviewTime,
              interviewType,
              toolResult,
            );
          }
          return toolResult;
        } catch (error) {
          if (committedBookingFallback) {
            logger.error(
              `[booking] 外部已确认报名状态，回执后处理异常（保留已报名口径）: ${toErrorMessage(error)}`,
            );
            return committedBookingFallback;
          }
          logger.error(`预约面试失败: ${toErrorMessage(error)}`);
          context.ledger.recordBookingAttempt(false);
          await recordBookingEvent(
            opsEventsRecorder,
            context,
            'booking.failed',
            jobId,
            interviewTime,
            {
              reason: toErrorMessage(error),
            },
          );
          const hostingPaused = await pauseUserHosting(
            userHostingService,
            context.session.sessionId,
            '预约异常',
          );
          return {
            ...buildToolError({
              errorType: TOOL_ERROR_TYPES.BOOKING_REQUEST_FAILED,
              outcome: '预约失败',
              replyInstruction:
                '用真人招募者口吻简短说明会让同事确认，并停止继续推进；不要透露接口错误。',
              details: { jobId, reason: toErrorMessage(error) },
            }),
            hostingPaused,
            sideEffect: buildBookingFailureRecordIntent({
              context,
              jobId,
              interviewTime,
              errorType: TOOL_ERROR_TYPES.BOOKING_REQUEST_FAILED,
              failureReason: toErrorMessage(error) || '未知错误',
            }),
          };
        }
      },
    });
  };
}

function readIdentity(
  form: BookingCollectionForm,
  contract: readonly ContractFieldDef[],
): Partial<Record<'name' | 'phone' | 'age' | 'gender', string>> {
  const identity: Partial<Record<'name' | 'phone' | 'age' | 'gender', string>> = {};
  for (const field of contract) {
    if (!field.systemField) continue;
    const slot = form.slots[field.labelId];
    if (slot?.state === 'filled' && slot.value?.value) {
      identity[field.systemField] = slot.value.value;
    }
  }
  return identity;
}

async function buildLabelList(params: {
  form: BookingCollectionForm;
  contract: readonly ContractFieldDef[];
  spongeService: SpongeService;
  tokenContext: ReturnType<typeof buildSpongeTokenContext>;
}): Promise<
  | { labelList: InterviewBookingLabelValue[] }
  | { errorLabelId: number; errorField: string; message: string }
> {
  const labelList: InterviewBookingLabelValue[] = [];
  for (const field of params.contract) {
    const slot = params.form.slots[field.labelId];
    if (slot?.state !== 'filled' || !slot.value) {
      return {
        errorLabelId: field.labelId,
        errorField: field.labelTitle,
        message: '槽位未填',
      };
    }
    if (field.fieldType === 'SINGLE_OPTION' || field.fieldType === 'MULTIPLE_OPTION') {
      if (!slot.value.optionCodes?.length) {
        return {
          errorLabelId: field.labelId,
          errorField: field.labelTitle,
          message: '选项字段缺 optionCodes',
        };
      }
      labelList.push({
        labelId: field.labelId,
        options: slot.value.optionCodes.map((optionCode) => ({ optionCode })),
      });
      continue;
    }

    let value = slot.value.value;
    if (field.fieldType === 'FILE' && /^https?:\/\//iu.test(value)) {
      const upload = await params.spongeService.uploadAttachmentFromUrl(
        { fileUrl: value },
        params.tokenContext,
      );
      value = upload.cloudStorageKey;
    }
    if (!value.trim()) {
      return {
        errorLabelId: field.labelId,
        errorField: field.labelTitle,
        message: '文本字段为空',
      };
    }
    labelList.push({ labelId: field.labelId, value });
  }
  return { labelList };
}

async function pauseUserHosting(
  service: UserHostingService,
  chatId: string,
  reason: string,
): Promise<boolean> {
  try {
    return (await service.pauseUser(chatId, { source: 'interview_booking', reason })) === true;
  } catch (error) {
    logger.error(`[booking] 暂停托管失败: ${toErrorMessage(error)}`);
    return false;
  }
}

/**
 * 海绵已返回 success=true 后，外部工单已是不可回滚事实。后续本地/记忆写入失败
 * 必须告警并交给修复机制，不能穿透到外层 catch 将真实成功改口为“预约失败”。
 */
async function runPostBookingWrite(
  label: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    logger.error(`[booking] 工单已创建，${label}失败（不回滚预约）: ${toErrorMessage(error)}`);
  }
}

async function recordBookingEvent(
  recorder: OpsEventsRecorderService,
  context: ToolBuildContext,
  eventName: 'booking.failed' | 'booking.succeeded',
  jobId: number,
  interviewTime: string | undefined,
  payload: Record<string, unknown>,
  workOrderId?: number | null,
): Promise<void> {
  const suffix =
    workOrderId != null
      ? String(workOrderId)
      : `${context.session.sessionId}:${eventName}:${jobId}:${interviewTime ?? 'wait_notice'}`;
  await recorder.recordEvent({
    corpId: context.session.corpId,
    eventName,
    idempotencyKey: suffix,
    ...(context.session.inputOccurredAt ? { occurredAt: context.session.inputOccurredAt } : {}),
    botImId: context.session.botImId,
    managerName: context.session.botUserId,
    userId: context.session.userId,
    chatId: context.session.sessionId,
    payload: { job_id: jobId, interview_time: interviewTime ?? null, ...payload },
  });
}

interface IdentityValues {
  name: string;
  phone: string;
  age: string;
  gender: string;
}

interface JobInfo {
  brandName?: string;
  storeName?: string;
  storeCity?: string;
  jobName?: string;
}

function readJobInfo(job: JobDetail): JobInfo {
  const storeInfo =
    job.basicInfo?.storeInfo && typeof job.basicInfo.storeInfo === 'object'
      ? job.basicInfo.storeInfo
      : null;
  return {
    brandName: normalizeText(job.basicInfo?.brandName),
    storeName: normalizeText(storeInfo?.storeName) ?? normalizeText(job.basicInfo?.storeName),
    storeCity: normalizeText(storeInfo?.storeCityName) ?? normalizeText(job.basicInfo?.cityName),
    jobName: normalizeText(job.basicInfo?.jobName) ?? normalizeText(job.basicInfo?.jobNickName),
  };
}

async function notifyBooking(
  notifier: PrivateChatMonitorNotifierService,
  context: ToolBuildContext,
  identity: IdentityValues,
  job: JobInfo,
  interviewTime: string | undefined,
  interviewType: string | undefined,
  toolOutput: Record<string, unknown>,
): Promise<void> {
  try {
    await notifier.notifyInterviewBookingResult(
      {
        candidateName: identity.name,
        contactName: context.session.contactName,
        phone: identity.phone,
        genderLabel: identity.gender,
        ageText: `${identity.age}岁`,
        interviewTime: interviewTime ?? '等待通知（面试官电话联系）',
        interviewType,
        brandName: job.brandName,
        storeName: job.storeName,
        jobName: job.jobName,
        botUserName: context.session.botUserId,
        botImId: context.session.botImId,
        toolOutput,
      },
      context.session,
    );
  } catch (error) {
    logger.error(`面试预约通知发送异常: ${toErrorMessage(error)}`);
  }
}

function normalizeText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function assertIdentity(values: ReturnType<typeof readIdentity>): asserts values is IdentityValues {
  if (!values.name || !values.phone || !values.age || !values.gender) {
    throw new Error('identity fields missing');
  }
}
