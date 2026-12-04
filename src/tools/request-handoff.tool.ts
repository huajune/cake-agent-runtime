import { isOwnedBookingWorkOrder } from '@tools/booking/booking-ownership.util';
import { selectCandidateBookingPointers } from '@biz/candidate-progress/policies/legacy-progress.policies';
import {
  resolveEffectiveFocusJob,
  resolveEffectiveActiveBookingJobIds,
  resolveEffectiveBookingWorkOrders,
} from '@tools/shared/turn-job-context';
// business-rules: HO-01, HO-02, HO-03, HO-04, IB-09, SW-03, SW-06
import { Logger } from '@nestjs/common';
import { tool } from 'ai';
import { z } from 'zod';
import { ChatSessionService } from '@biz/message/services/chat-session.service';
import { SessionStateService } from '@memory/short-term/session-state.service';
import { LongTermService } from '@memory/long-term/long-term.service';
import { InterventionService } from '@biz/intervention/intervention.service';
import { HandoffRecorderService } from '@biz/handoff-events/handoff-recorder.service';
import { ToolBuilder } from '@shared-types/tool.types';
import { buildToolError, TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';
import { HANDOFF_REASON_CODES, HANDOFF_REASON_LABELS } from '@enums/handoff-reason.enum';
import { extractLatestUserMessage } from './shared/chat-history.util';

const logger = new Logger('request_handoff');

// 程序记忆层（procedural memory）工具绑定规则；总目录：docs/prompt-rule-ledger.md
const DESCRIPTION = `候选人遇到你无法自助推进、需要真人介入的阻塞时调用——**不限会话阶段**：岗位咨询、收资、约面、面试后、入职跟进期间都可能触发（具体见下方触发场景表，其中 6/7/9/10 等场景在约面及之后阶段最常见）。**调用即短路本轮——runtime 会自动结束本轮，候选人本次不会收到任何回复**（例外：本轮已有成功的报名/改约/取消结果时，runtime 会先把该结果确定性地告知候选人再暂停），副作用（暂停托管 / 飞书告警 / case 状态变更）全部异步执行。

**两条常见漏归类**：答不上岗位/门店规定类问题（试用期、工服、排班上限、体检点、合同形式等）走 salary_admin_inquiry 并在 missingJobInfo 列出缺失字段；面试时间协调（候选人的时间与可约场次对不上、需要门店特批时段）走 interview_slot_coordination。这两类不要归 other。

## 前置条件
- 命中下列场景即可调用。候选人要求真人、披露本人残障或追问本人面试结果时，即使没有预约也静默转人工
- 若对话文本已明确出现已面试、面试通过、店长已联系/店长指定到某家店、报到/培训/办入职等**面试后状态**，即使 [当前预约信息] 缺失也必须按对应场景（5 interview_result_inquiry / 7 self_recruited_or_completed）调用；本轮仍会沉默，托管会被异步关闭。注意两个例外：候选人提"改期/取消"不适用本条，按场景 6 的自助优先规则处理；单说"已预约/约过了"也不足以触发本条，需结合上述面试后信号判断
- 若候选人说明银行卡异常、被起诉、房贷断供、不能用本人卡收薪（场景 20 personal_pay_attendance），或追问税务/发薪主体导致你无法确认岗位规则（场景 12 salary_admin_inquiry），也调用本工具，本轮沉默并由人工跟进

## 触发场景（出现任一即调用）
1. cannot_find_store：候选人反馈找不到门店、导航错、门店地址错等定位问题，且 send_store_location 仍无法解决
2. no_reception：候选人到店后联系不上负责人、店长不在、无人接待、电话打不通
3. booking_conflict：门店反馈查不到预约、与系统记录冲突、现场说没有你预约的岗位
4. onboarding_paperwork：候选人询问或进入入职对接——报到、入职、上岗、培训、办手续、到店安排等面试之后的环节。本人岗位已列入 [近期已通过/待入职工单] 时，其结果咨询、试工/报到改期也归本场景，不能把它当作面试改约。**面试结束之后的环节不归你处理**：无论是否已通过、无论工单或岗位数据写了什么，都调用本工具，不自行作答或安排
5. interview_result_inquiry：候选人主动追问面试结果/是否通过/录取通知。**无论 [当前预约信息] 是否已显示「面试通过时间」或「当前状态: 面试成功」都必须调用**——面试结果只能由真人播报，你不得自行告知通过/未通过，更不得接着给出报到、到店时间、带证件等面试后安排
6. modify_appointment：候选人**主动**要求改时间/取消/重排**已确认的**面试
   - **自助优先（重要）**：改时间先用 duliday_modify_interview_time、取消先用 duliday_cancel_work_order（[当前预约信息] 带「工单号」时即可自助）。**只有这两个工具返回失败、或拿不到工单号时，才用本码转人工**——不要在能自助时直接转人工
   - 查不到工单不等于没有预约。候选人要求处理已约面试、但系统查不到编号（含真人带外安排）时，用本码请人工先核实再处理；禁止索要内部编号、否认预约或声称已取消，不重新报名
   - **仅查询某个面试时段是否可约，不构成改约请求**：precheck 后直接回答可约时段并等待候选人确认，不调用本工具。严禁把 reasonCode 换成 other 绕过这条规则
   - 首次约面中，候选人从招募经理给出的可选时段里选择时间，继续 booking 流程，不按改期转人工
   - 系统里 active case 的 interview_time 早于今天时，视为过期数据，不得单凭该记录推断候选人要求改期或触发转人工
7. self_recruited_or_completed：候选人称已被该门店面试通过/已在门店上班/餐厅自招/办入职/试工试做。**关键词触发**：消息中出现"试工 / 试做 / 上岗 / 入职 / 已面试过 / 已通过"等明确信号时，即使没有"店长"等其他线索也必须按本场景调用，不得当作普通新候选人继续约面或登记
8. no_match_or_group_full：放宽品牌/区域重查后仍无匹配岗位，**且对应兼职群已满（invite.group_full）**、无法自助拉群维护，需人工跟进扩群 / 跨城跨区推荐。**这是常见兜底场景**：当你已用 duliday_job_list 去掉品牌限制、保留硬约束重查仍无岗，且 invite_to_group 返回"群满"时，按本码转人工，不要再笼统归为 other
   - **例外（不转人工）**：若 invite_to_group 返回的是"该城市/平台本就没有兼职群"（invite.no_group_in_city / invite.no_group_available，区别于群满），属于"推荐无岗且没有兼职群"场景，**不要**调用本工具转人工——按 invite_to_group 的 replyInstruction 自然收口、继续托管即可
9. system_blocked：precheck / booking 等工具返回结构性错误导致无法自助推进（如 precheck 持续 missingFields 卡住 booking、booking 返回 ${TOOL_ERROR_TYPES.BOOKING_REJECTED} 且非报名人数已满）。本质是**系统报错让流程转不下去、你无法替候选人完成报名登记，而非候选人自身原因**——需运营在后台核对资料、手动补录报名或修复数据。reason 里用平实语言写清「候选人卡在哪一步、资料是否已收齐、需要人工做什么」，不要只贴报错码。**报名人数超上限用 booking_capacity_full、拉群接口失败用 group_invite_failed，不要归入本码**
10. booking_capacity_full：duliday_interview_booking 返回"报名人数已超出上限"类失败——资料已齐、时间已定但岗位名额满，需人工确认能否加名额或协调其他时段/门店。这不是系统故障，严禁归入 system_blocked
11. group_invite_failed：候选人已同意进群，但 invite_to_group 返回接口拒绝（invite.api_rejected / bot 非好友 / bot 不在群 / errcode 异常等，**非群满、非该城市无群**），无法完成拉群，需人工手动邀请或维护
12. salary_admin_inquiry：**岗位级口径答不上**——候选人问的是岗位/门店的通用规定（薪资范围与阶梯算法、结算周期、发薪主体/合作模式、三方协议、合同/协议条款、签约主体与合同形式、社保、试用期、工作餐、工服、排班上限、体检点/健康证认可机构、发型等），你先用 duliday_job_list 等岗位工具的字段查证，字段确实没有答案时当轮按本码调用本工具。**用本码时必传 missingJobInfo**：逐项列出候选人问到而岗位字段没有答案的信息点——这类问题本质是岗位数据缺口，告警卡片会连同当前岗位一起展示给运营补录。**承诺找人确认时必须当轮调用本工具**，不要复读兜底、不要凭常识编造合同或薪资口径。针对候选人个人账务的问题不用本码，见场景 20
13. interview_slot_coordination：候选人有明确的硬性时间窗，precheck 确认系统可约场次均无法覆盖且候选人明确不接受现有场次，需人工与门店协调特殊时段。与 modify_appointment 区分：本码用于**尚未预约成功**的时段协调，不是改期
   - **暂无可自助预约的时段**：precheck 返回 nextAction=interview_time_manual_handoff，且资料已经收齐时，按本码请同事核实安排。reason 依实时回执写明只标日期、场次已过或近期没有可约场次。严禁自行承诺「我会在截止前帮你提交 / 留意来电」后不转人工。
14. identity_age_exception：候选人身份/年龄处于岗位硬要求边界，或身份变更后登记信息仍导致错误过滤，且你已按"何时不调用"的要求重查替代岗仍无果，需人工裁量能否破例或人工修正登记信息。本人残障披露或相关应聘资格询问走 disability_disclosure，无需重查替代岗
15. store_no_show：门店/面试官未履约——约好的电话面试没人打、AI 面试码/面试通知没收到、等通知岗面试官一周不联系、到店后临场协调无果。与 no_reception（到店无人接待）区分：本码覆盖电话/线上/等通知等非到店形态
16. out_of_band_booking_inquiry：候选人说自己已经约了/报了名（真人手工登记、另一联系人代报、其它渠道），但 [当前预约信息] 与本会话都查不到工单，需人工核实预约归属后再处理
17. store_hiring_status_check：候选人指认某家门店是否还在招、是否已开业/闭店，岗位工具查不到该店或与候选人说法矛盾，需人工向门店核实
18. duplicate_signup：报名被海绵拒绝「已报名该岗位或品牌」，候选人否认或说想换店，需人工核对既有工单后处理
19. employment_affairs：已入职候选人的在职事务——换店、转全职、离职后回流、住宿、打卡、班表、工伤等。**工伤或人身安全相关必须在 reason 首句写明**，运营按急件处理
20. personal_pay_attendance：候选人个人的薪资考勤与账务个案，包括工资到账、工时核对、补卡，以及**个人银行卡异常**（冻结/被起诉/房贷断供等无法用本人卡收薪）、**拒绝用本人卡收薪**（要微信/支付宝/他人卡且不接受规则）、**开各类证明**（失业金、实习证明、工作证明、收入证明）——你查不到本人结算数据也给不了个案方案，转结算对接人核对。这些都不是岗位数据缺口，不用 salary_admin_inquiry、不传 missingJobInfo
21. platform_operation：候选人在平台操作上卡住——抢单、审核不通过、健康证上传失败、签署承揽协议、打卡异常等，需平台客服处理
22. human_handoff_request：候选人明确要真人或工作人员接手、联系本人时立即静默转人工。各阶段均可用，无需预约记录。正常咨询客服岗位或否定转人工时继续回答原问题
23. disability_disclosure：候选人主动披露本人残障，或询问残障者能否应聘时，直接静默转人工。无需预约记录，不追问身体细节、不自动判断准入。临时身体不适、谈他人经历按原诉求处理
24. other：明显需人工介入、且确实不属于以上各类的阻塞场景（真正的兜底，能归类就不要用 other）

## 何时不调用
- 如果候选人只是常规询问门店位置/路线，先用 send_store_location 处理，不要直接转人工
- 如果只是你上一轮主动推荐的岗位在收资后发现年龄/性别/班次/学历等硬条件不匹配，且候选人没有已确认预约、入职办理、门店异常、风险投诉等人工阻塞，不要直接调用本工具。先说明当前岗位不匹配，再用 duliday_job_list 去掉原品牌限制、保留候选人的位置/年龄/身份/时间窗等硬约束重查可匹配替代岗位；查后确实没有自助推进路径时，才按 invite_to_group 或本工具兜底（此时转人工用 reasonCode="no_match_or_group_full"，不要用 other；群满/无群的分界见场景 8）

## 执行效果
- runtime 立即结束本轮 loop，候选人本次不会收到任何回复
- 异步执行「暂停托管 + case 状态改为 handoff + 飞书告警」

## 参数
- reasonCode：触发场景表中的枚举之一
- reason：结合候选人原话描述阻塞点
- actionAdvice（可选）：根据当前实际阻塞点，用一句话向招募经理建议明确的下一步动作

## 硬规则
- 调用本工具后，**禁止再生成任何对外文本**，也不得继续调用其它工具
- 严禁在本轮继续推进其他任务（换岗位、改约时间、收资料等）`;

const inputSchema = z.object({
  // 枚举值域唯一来源：@enums/handoff-reason.enum（toolSelectable 的码，顺序即触发场景编号）
  reasonCode: z.enum(HANDOFF_REASON_CODES).describe('转人工原因代码'),
  reason: z
    .string()
    .describe('具体原因：仅依据候选人原话和工具事实说明阻塞点；未知姓名、手机号或工单号不得补全'),
  actionAdvice: z
    .string()
    .optional()
    .describe(
      '建议动作：只写需要人工核实或处理的下一步，不填写姓名、手机号或工单编号。身份和单据由运行时另行携带；资料缺失就建议人工核实，禁止用示例或常见占位值补全',
    ),
  missingJobInfo: z
    .array(z.string())
    .optional()
    .describe(
      'reasonCode=salary_admin_inquiry 时必传：逐项列出候选人问到而岗位工具/字段没有答案的信息点（岗位数据缺口）。告警卡片会连同当前焦点岗位展示给运营补录岗位数据',
    ),
});

/**
 * request_handoff 工具
 *
 * 当 Agent 判断候选人遇到无法自助推进的阻塞（不限会话阶段：咨询/收资/约面/
 * 面试后/入职跟进均可能触发）时调用。
 *
 * 行为约定（与 skip_reply 同属「短路工具」）：
 * - 调用即由 runtime 立即结束本轮 loop，本轮不再生成任何对外回复
 * - 工具返回 sideEffect intent；最终 outcome 被采纳后，由统一出口执行暂停托管 + 飞书告警 + handoff 底账
 * - 即便没有 active case，也会异步暂停托管，避免 Agent 继续与候选人对话
 *
 * Agent 调用前不要再尝试组织安抚/收口话术——本轮就是沉默。
 */
export function buildRequestHandoffTool(
  interventionService: InterventionService,
  chatSessionService: ChatSessionService,
  sessionService: SessionStateService,
  longTermService: LongTermService,
  _handoffRecorder: HandoffRecorderService,
): ToolBuilder {
  return (context) => {
    return tool({
      description: DESCRIPTION,
      inputSchema,
      execute: async ({ reasonCode, reason, actionAdvice, missingJobInfo }) => {
        const chatId = context.session.chatId ?? context.session.sessionId;

        if (!chatId) {
          return buildToolError({
            errorType: TOOL_ERROR_TYPES.MISSING_CHAT_ID,
            outcome: '缺少 chatId，无法转人工',
            replyInstruction:
              '当前调用缺少 chatId 上下文，本轮不要再调用其他工具；这是结构性问题，无法通过对话恢复。',
            successField: 'dispatched',
          });
        }

        const isOnboarding = reasonCode === 'onboarding_paperwork';
        // 面后归属和在途状态已在开轮快照裁决过。旧调用方没有该快照时，仍可读取本人的指针。
        const readLegacyPointers =
          context.archive.bookingWorkOrders === undefined &&
          context.archive.recentPostInterviewEntries === undefined;
        const pointers = readLegacyPointers
          ? await longTermService
              .getActiveBookings(context.session.corpId, context.session.userId)
              .catch(() => [])
          : [];
        // 带外工单：真人后台手工建单或另一个微信联系人报的名，不在本联系人的 active_booking
        // 里，但 [当前预约信息] 已按手机号查到并展示给了模型。候选人据此要求改期时，
        // 不能退回"首次约面"流程自助报可约时段、重发收资单（生产 chat 6aa215c8ce406a6aeed2ce3d），
        // 而是带着这张工单号转人工核实归属后处理。
        // 本轮预约快照（按手机号查得，含自建与带外）是卡片工单号的首选来源：通过本人校验的
        // 优先，其次任一可见工单；快照为空再退回指针 / 本轮改约核验到的工单号。
        // 改约例外：本轮工具已核验到具体工单（改约工具 / precheck 命中在途预约）时以它为准——
        // 快照有多张工单时首张未必是候选人要改的那张。
        const snapshotRefs = resolveEffectiveBookingWorkOrders(context);
        const postInterview = context.archive.recentPostInterviewEntries ?? [];
        const postIds = new Set(postInterview.map((entry) => entry.workOrderId));
        const activeBooking = selectCandidateBookingPointers(pointers, snapshotRefs).find(
          (pointer) => !postIds.has(pointer.work_order_id),
        );
        const isModifyAppointment = reasonCode === 'modify_appointment';
        const verifyOwnership =
          isModifyAppointment ||
          reasonCode === 'out_of_band_booking_inquiry' ||
          reasonCode === 'duplicate_signup';
        const reviewRef =
          verifyOwnership &&
          snapshotRefs.length === 1 &&
          context.archive.bookingWorkOrders?.some(
            (ref) => ref.workOrderId === snapshotRefs[0].workOrderId,
          )
            ? snapshotRefs[0]
            : null;
        const snapshotWorkOrder = snapshotRefs.find(isOwnedBookingWorkOrder) ?? reviewRef;
        const outOfBandWorkOrder = snapshotRefs.find((ref) => ref.source === 'out_of_band') ?? null;
        const resolvedId = context.ledger.jobs.resolvedWorkOrderId;
        const turnResolvedWorkOrderId =
          verifyOwnership && resolvedId != null && !postIds.has(resolvedId)
            ? resolvedId
            : undefined;
        let workOrderId =
          (isModifyAppointment ? turnResolvedWorkOrderId : undefined) ??
          snapshotWorkOrder?.workOrderId ??
          activeBooking?.work_order_id ??
          turnResolvedWorkOrderId ??
          null;
        const activeJobIds = resolveEffectiveActiveBookingJobIds(context);
        if (
          isModifyAppointment &&
          activeBooking?.work_order_id == null &&
          turnResolvedWorkOrderId == null &&
          outOfBandWorkOrder
        ) {
          logger.log(
            `request_handoff(modify_appointment) 无 active_booking，回落带外工单转人工: chatId=${chatId}, workOrderId=${outOfBandWorkOrder.workOrderId}`,
          );
        }

        // 转人工当轮的焦点岗位：让运营的「岗位数据缺口榜 / 满岗信号榜」能直接定位到岗位。
        // 改约优先本轮 precheck 命中在途预约的岗位（与上方工单号成对）；其余优先本轮焦点岗位，
        // 没有焦点岗位（如只有进行中工单）时退回在约岗位。
        // 纯闲聊/开场即转人工时为 null，属正常缺失，不做兜底猜测。
        let jobId: number | null;
        if (isOnboarding && workOrderId == null && !activeJobIds.length && postInterview.length) {
          // 入职卡片只附同一张工单的岗位号。多张面后工单须由本轮已核验的岗位唯一确定。
          const verifiedJobId = context.ledger.jobs.attestedFocusJob?.jobId;
          const matching =
            postInterview.length === 1
              ? postInterview
              : postInterview.filter(
                  (entry) => verifiedJobId != null && entry.jobId === verifiedJobId,
                );
          const record = matching.length === 1 ? matching[0] : undefined;
          workOrderId = record?.workOrderId ?? null;
          jobId = record?.jobId ?? null;
        } else if (isOnboarding) {
          jobId = snapshotWorkOrder
            ? snapshotWorkOrder.jobId
            : activeBooking
              ? (activeBooking.job_id ?? null)
              : (activeJobIds[0] ?? null);
        } else if (verifyOwnership && workOrderId != null) {
          jobId =
            snapshotRefs.find((ref) => ref.workOrderId === workOrderId)?.jobId ??
            (turnResolvedWorkOrderId === workOrderId ? context.ledger.jobs.resolvedJobId : null) ??
            pointers.find((pointer) => pointer.work_order_id === workOrderId)?.job_id ??
            null;
        } else {
          jobId =
            context.ledger.jobs.confirmedBookings.find(
              (booking) =>
                booking.ownedByCandidate &&
                booking.workOrderId != null &&
                booking.workOrderId === workOrderId,
            )?.jobId ??
            resolveEffectiveFocusJob(context)?.jobId ??
            snapshotWorkOrder?.jobId ??
            activeJobIds[0] ??
            null;
        }

        // 没查到系统工单不能证明没有真人带外预约。这里只提交人工核实意图，
        // 不执行取消/改期，也不把模型选中的原因码当成预约已确权的证据。
        const needsBookingVerification = isModifyAppointment && workOrderId == null;
        if (needsBookingVerification) {
          logger.log(
            `request_handoff(modify_appointment) 未查到工单，请人工核实预约: chatId=${chatId}`,
          );
        }

        // botImId 缺失时，飞书告警无法 @ 到对应招募负责人（recruitment_cases 废弃后已无 case.bot_im_id
        // 可兜底）。正常生产链路 botImId 必有值；这里显式告警，让漏 @ 的边缘场景可观测、可排查。
        if (!context.session.botImId) {
          logger.warn(
            `request_handoff 缺少 botImId，飞书告警将无法 @ 招募负责人: chatId=${chatId}, code=${reasonCode}`,
          );
        }

        const [recentMessages, sessionState] = await Promise.all([
          chatSessionService.getChatHistory(chatId, 10).catch(() => []),
          sessionService
            .getSessionState(
              context.session.corpId,
              context.session.userId,
              context.session.sessionId,
            )
            .catch(() => null),
        ]);

        return {
          dispatched: true,
          shortCircuited: true,
          sideEffect: {
            kind: 'general_handoff',
            source: 'agent_tool',
            alertLabel: HANDOFF_REASON_LABELS[reasonCode] ?? '需人工跟进',
            reasonCode,
            reason:
              (needsBookingVerification ? '系统未查到工单，需人工先核实预约再处理。' : '') +
              (reason?.trim() || HANDOFF_REASON_LABELS[reasonCode] || '需要人工协助'),
            origin: 'agent_tool',
            actionAdvice: actionAdvice?.trim(),
            missingJobInfo: missingJobInfo?.map((item) => item.trim()).filter(Boolean),
            currentMessageContent: extractLatestUserMessage(recentMessages),
            recentMessages: recentMessages.map((m) => ({
              role: m.role as 'user' | 'assistant',
              content: m.content,
              timestamp: m.timestamp,
            })),
            sessionState,
            stage: context.archive.currentStage ?? null,
            botImId: context.session.botImId,
            workOrderId,
            jobId,
            recordHandoff: true,
          },
          instruction:
            '本轮 runtime 已自动结束，托管将异步暂停，飞书人工告警将异步发送。禁止再生成任何文本或调用其他工具。',
        };
      },
    });
  };
}
