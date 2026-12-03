import {
  resolveEffectiveFocusJob,
  resolveEffectiveActiveBookingJobIds,
} from '@tools/shared/turn-job-context';
// business-rules: GP-03
import type { ToolActionService } from './actions/tool-action.service';
import { actionReceiptFields, unresolvedActionReceipt } from './actions/business-action.util';
import { toErrorMessage } from '@infra/utils/error.util';
import { publicAiInterviewRemark } from './booking/booking-reply-format.util';
import { Logger } from '@nestjs/common';
import { tool } from 'ai';
import { z } from 'zod';
import { MessageSenderService } from '@channels/wecom/message-sender/message-sender.service';
import { SendMessageType } from '@channels/wecom/message-sender/dto/send-message.dto';
import { GeocodingService } from '@infra/geocoding/geocoding.service';
import type { GeocodeCandidate } from '@infra/geocoding/geocoding.types';
import { SpongeService } from '@sponge/sponge.service';
import type { JobDetail } from '@sponge/sponge.types';
import { ToolBuilder } from '@shared-types/tool.types';
import { buildToolError, TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';
import { buildSpongeTokenContext } from '@tools/shared/sponge-token-context.util';
import { requiresStoreVisit } from '@sponge/interview-method';
import { buildJobPolicyAnalysis } from '@tools/job-list/job-policy-parser';
import { canUseFactForAction } from '@tools/shared/action-confidence';
import {
  findStoreReferencedJobs,
  matchesExplicitStoreReference,
  pickBestReferencedJob,
} from '@resolution/job';
import { mapJobsToRecommendedSummaries } from '@tools/job-list/job-summary.util';
import { normalizedIncludes } from '@resolution/notary/text-normalization';
import { stripMessageDecorations } from '@resolution/signal/markers';
import { ACTION_KIND, ACTION_STATE } from '@shared-types/action-execution.contract';

const logger = new Logger('send_store_location');

const DESCRIPTION = `向候选人发送面试地点或工作门店的企微位置消息（不是文本回复）。

## 使用场景
- 已经明确具体岗位或门店后，候选人询问地址、索要定位或咨询路线导航时优先调用
- 已有进行中的面试预约时，上述问法默认是在问面试地点，不是工作门店

## 参数规则
- referenceText 必填：候选人本轮点名品牌/门店时，逐字复制对应原文；只说“发定位”等未点名请求时传空字符串。不得因为候选池查不到而改传空字符串。
- jobId 可选：
  - 当前焦点岗位已经唯一明确时，可省略，让工具自动复用当前焦点岗位
  - 若最近同时聊了多个岗位或门店，必须传入明确的 jobId；不明确时先向候选人问清楚是哪家店
- destination 默认 auto：进行中预约优先面试地点；明确问上班地址时传 store；明确问面试地址时传 interview

## 执行效果
- 工具直接向当前企微会话发送位置消息（不是普通文本回复）
- 成功后通常只需要再补一句简短确认

## 硬规则
- 不要凭记忆手写坐标或自己拼定位 payload；只通过此工具发送
- 候选人点名的品牌/门店与 jobId 不一致或指称不唯一时，工具拒绝发送；先核对具体门店后改传 jobId
- 如果工具返回 _fixedReply，必须原样输出，不要额外再重写一遍地址说明
- 若面试地址与工作门店不同，_fixedReply 会明确说明两个地址，必须原样输出
- 若工具返回失败且同时带回 interviewAddress/storeAddress，按 _fixedReply 或 _replyInstruction 告知正确目的地
- 工具返回 floorHint 不为空时，_fixedReply 已包含楼层/铺号提示，直接原样发送即可，不要再重复编造楼层信息

## 空头承诺禁忌
- 本轮回复中只要承诺发送位置消息，**必须**本轮实调本工具
- 已说要发定位但没调本工具 = 空头承诺，候选人下轮没收到定位会困惑或流失
- 工具调用失败时只能用工具返回的正确目的地地址兜底；进行中预约禁止拿 storeAddress 代替 interviewAddress`;

const inputSchema = z.object({
  jobId: z.number().int().optional().describe('目标岗位 jobId。若当前焦点岗位已唯一明确，可省略'),
  referenceText: z
    .string()
    .describe(
      '候选人本轮点名的品牌/门店原文；未点名时传空字符串。点名但目录无匹配也必须保留原文，不能借旧焦点发送。',
    ),
  destination: z
    .enum(['auto', 'interview', 'store'])
    .optional()
    .describe('目的地类型；默认 auto，进行中预约优先面试地点'),
});

function pickString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function pickNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function extractStoreLocation(job: JobDetail): {
  storeName: string | null;
  storeAddress: string | null;
  latitude: number | null;
  longitude: number | null;
} {
  const basicInfo = (job.basicInfo ?? {}) as Record<string, unknown>;
  const storeInfo =
    basicInfo.storeInfo && typeof basicInfo.storeInfo === 'object'
      ? (basicInfo.storeInfo as Record<string, unknown>)
      : {};

  return {
    storeName: pickString(storeInfo.storeName) ?? pickString(basicInfo.storeName),
    storeAddress:
      pickString(storeInfo.storeAddress) ??
      pickString(storeInfo.address) ??
      pickString(basicInfo.storeAddress),
    latitude: pickNumber(storeInfo.latitude),
    longitude: pickNumber(storeInfo.longitude),
  };
}

type LocationDestination = 'interview' | 'store';
type InterviewLocationSource = 'same_as_workplace' | 'custom';

const SAME_AS_WORKPLACE_ADDRESS_VALUES = new Set([
  '同工作地址',
  '同工作地点',
  '同门店地址',
  '同门店地点',
  '与工作地址相同',
  '与工作地点相同',
  '与门店地址相同',
]);

function normalizeAddressForComparison(value: string | null): string {
  return (value ?? '').replace(/[\s，。！？、；：,.!?;:（）()\-]/g, '').toLowerCase();
}

function addressesDiffer(first: string | null, second: string | null): boolean {
  const a = normalizeAddressForComparison(first);
  const b = normalizeAddressForComparison(second);
  if (!a || !b) return false;
  return !a.includes(b) && !b.includes(a);
}

function resolveInterviewLocationSource(
  interviewAddress: string,
  storeAddress: string | null,
): InterviewLocationSource {
  const normalizedInterviewAddress = normalizeAddressForComparison(interviewAddress);
  if (SAME_AS_WORKPLACE_ADDRESS_VALUES.has(normalizedInterviewAddress)) {
    return 'same_as_workplace';
  }
  return addressesDiffer(interviewAddress, storeAddress) ? 'custom' : 'same_as_workplace';
}

function resolveDestination(input: {
  requested: 'auto' | 'interview' | 'store' | undefined;
  isActiveBooking: boolean;
  interviewAddress: string | null;
  offlineInterview: boolean;
  currentUserMessage?: string;
}): LocationDestination {
  const explicitlyAsksForWorkplace = /上班|工作(?:地点|地址)|入职后|工作门店/u.test(
    input.currentUserMessage ?? '',
  );
  const ambiguousJourneyQuestion = /地址|位置|定位|导航|怎么走|找不到|搞错|过去|到店/u.test(
    input.currentUserMessage ?? '',
  );

  if (explicitlyAsksForWorkplace) return 'store';
  if (input.requested === 'interview' && input.offlineInterview) return 'interview';
  if (input.requested === 'store' && !input.isActiveBooking) return 'store';
  if (input.requested === 'store' && !ambiguousJourneyQuestion) return 'store';
  if (input.isActiveBooking && input.interviewAddress && input.offlineInterview) return 'interview';
  return 'store';
}

function geocodeQueryForInterviewAddress(address: string): string {
  return address
    .replace(/^新店开业前在/u, '')
    .replace(/(?:进行)?面试\s*$/u, '')
    .trim();
}

function interviewAddressAnchors(query: string): string[] {
  const bracketAnchors = Array.from(
    query.matchAll(/[（(]([^（）()]{2,})[）)]/gu),
    (match) => match[1],
  );
  return [...bracketAnchors, query]
    .map(normalizeAddressForComparison)
    .filter((value, index, values) => value.length >= 4 && values.indexOf(value) === index);
}

function candidateMatchesInterviewAddress(candidate: GeocodeCandidate, anchors: string[]): boolean {
  const candidateText = normalizeAddressForComparison(
    `${candidate.poiName}${candidate.formattedAddress}`,
  );
  const poiName = normalizeAddressForComparison(candidate.poiName);
  return anchors.some(
    (anchor) =>
      candidateText.includes(anchor) ||
      anchor.includes(candidateText) ||
      (poiName.length >= 4 && anchor.includes(poiName)),
  );
}

function selectInterviewLocationCandidate(
  query: string,
  candidates: GeocodeCandidate[],
): GeocodeCandidate | null {
  const reliableCandidates = candidates.filter(
    (candidate) =>
      canUseFactForAction('store_location_geocode', candidate.confidence) &&
      candidate.precision !== 'road',
  );
  if (reliableCandidates.length === 1) return reliableCandidates[0];

  const anchors = interviewAddressAnchors(query);
  const matched = reliableCandidates.filter((candidate) =>
    candidateMatchesInterviewAddress(candidate, anchors),
  );
  return matched.length === 1 ? matched[0] : null;
}

/**
 * 楼层提示匹配模式。只识别有"楼/层/F/B[1-9]"等明确楼层指示的片段，
 * 避免把"青塔西路 1 号"这种街道门牌号误判为楼层。
 *
 * 命中后会顺带把紧随其后的"X 号 / X-X 号 / X 室 / X 铺"等铺位号一起抓出来，
 * 因为候选人在商场里关心的是"几层 + 几号铺"。
 */
const FLOOR_HINT_PATTERN =
  /((?:负[一二三四五六七八九十]|地下[一二三四五1-5]|[BLF][1-5]|[1-9][0-9]?)[层楼F](?:[\s-]?\d{1,3}(?:[\s-]\d{1,3})?\s*(?:号|室|铺|档|位|窗口|商铺))?|(?:第)?[一二三四五六七八九十]+\s*层(?:[\s-]?\d{1,3}(?:[\s-]\d{1,3})?\s*(?:号|室|铺|档|位|窗口|商铺))?)/g;

/**
 * 从完整门店地址里抽出"楼层 / 单元号"等微定位信息。
 * 企微 location 卡片只显示场馆名，B1层 48-50 号这类关键定位埋在地址文本里候选人看不到，
 * 需要发卡片后再用一句文字补出来。
 */
function extractFloorHint(storeAddress: string | null): string | null {
  if (!storeAddress) return null;
  const normalized = storeAddress.replace(/\s+/g, '');

  const hits = new Set<string>();
  for (const match of normalized.matchAll(FLOOR_HINT_PATTERN)) {
    if (match[0]) hits.add(match[0]);
  }

  if (hits.size === 0) return null;
  return Array.from(hits).join(' ');
}

export function buildSendStoreLocationTool(
  spongeService: SpongeService,
  messageSenderService: MessageSenderService,
  geocodingService?: GeocodingService,
  actions?: ToolActionService,
): ToolBuilder {
  return (context) =>
    tool({
      description: DESCRIPTION,
      inputSchema,
      execute: async ({ jobId, destination, referenceText }) => {
        const candidateText = stripMessageDecorations(context.turnInput.currentUserMessage ?? '');
        const explicitReference = referenceText?.trim() ?? '';
        const focus = resolveEffectiveFocusJob(context);
        const knownJobs = [
          ...new Map(
            [
              ...(context.archive.candidatePool ?? []),
              ...(focus ? [focus] : []),
              ...context.ledger.jobs.fetchedJobs,
            ].map((job) => [job.jobId, job]),
          ).values(),
        ];
        const namedJobs = findStoreReferencedJobs(knownJobs, candidateText);
        const bookings = resolveEffectiveActiveBookingJobIds(context);
        const confirmed = context.ledger.jobs.confirmedBookingJobIds.filter((id) =>
          bookings.includes(id),
        );
        const uniqueBooking =
          confirmed.length === 1 ? confirmed[0] : bookings.length === 1 ? bookings[0] : null;
        const ambiguousBooking = uniqueBooking == null && bookings.length > 1;
        const defaultJobId = uniqueBooking ?? focus?.jobId;
        const fetchedThisTurn =
          context.ledger.jobs.attestedFocusJob?.jobId === jobId ||
          context.ledger.jobs.fetchedJobs.some((job) => job.jobId === jobId);
        // 已点名的其他店可查回后按海绵实名核验。泛指定位时模型入参不能替换唯一预约或焦点。
        if (
          !explicitReference &&
          !namedJobs.length &&
          (ambiguousBooking ||
            ((uniqueBooking != null || (candidateText.length > 0 && !fetchedThisTurn)) &&
              jobId != null &&
              defaultJobId != null &&
              jobId !== defaultJobId))
        ) {
          return buildToolError({
            errorType: TOOL_ERROR_TYPES.STORE_LOCATION_JOB_REFERENCE_MISMATCH,
            outcome: '定位目标与预约或当前焦点未对齐，未发送定位',
            replyInstruction: ambiguousBooking
              ? '有多个预约，先请候选人确认具体门店或面试。'
              : '按已确认的目标岗位改传正确 jobId。候选人点名其他门店时带上对应原话复核。',
            details: {
              jobId,
              expectedJobId: ambiguousBooking ? null : defaultJobId,
              activeBookingJobIds: bookings,
            },
          });
        }
        const resolvedJobId = jobId ?? defaultJobId ?? null;
        if (!resolvedJobId) {
          return buildToolError({
            errorType: TOOL_ERROR_TYPES.STORE_LOCATION_MISSING_JOB_ID,
            outcome: '缺少 jobId',
            replyInstruction:
              '没有明确的目标岗位 jobId。先从 [当前焦点岗位] 或会话上下文确认候选人具体在聊哪家门店；' +
              '不确定时先请候选人确认具体门店，再调用本工具。',
          });
        }

        const isActiveBooking = bookings.includes(resolvedJobId);

        if (
          !context.session.token ||
          !context.session.botImId ||
          !(context.session.imContactId || context.session.imRoomId)
        ) {
          return buildToolError({
            errorType: TOOL_ERROR_TYPES.STORE_LOCATION_MISSING_DELIVERY_CONTEXT,
            outcome: '缺少发送上下文',
            replyInstruction:
              '当前会话缺少发送定位所需的上下文（token / imBotId / imContactId / imRoomId）。' +
              '这是结构性问题，本轮不要重试；先核实候选人本轮点名的品牌和门店，无法唯一确认时先澄清。' +
              '禁止沿用旧焦点直接给出地址；确认目标门店后才可用文字告知地址。',
          });
        }

        let referenceVerified = false;
        try {
          const { jobs } = await spongeService.fetchJobs(
            {
              jobIdList: [resolvedJobId],
              pageNum: 1,
              pageSize: 1,
              options: {
                includeBasicInfo: true,
                includeInterviewProcess: true,
              },
            },
            buildSpongeTokenContext(context),
          );

          const matchedJob = jobs.find((job) => job.basicInfo?.jobId === resolvedJobId);
          if (!matchedJob) {
            return buildToolError({
              errorType: TOOL_ERROR_TYPES.STORE_LOCATION_JOB_NOT_FOUND,
              outcome: '未找到岗位',
              replyInstruction:
                '当前 jobId 对应的岗位查不到。先用 duliday_job_list 重新核对岗位状态；' +
                '不要透露 jobId 或接口细节给候选人。',
              details: { jobId: resolvedJobId },
            });
          }

          const store = extractStoreLocation(matchedJob);
          const candidatePool = [
            ...new Map(
              [...knownJobs, ...mapJobsToRecommendedSummaries([matchedJob])].map((job) => [
                job.jobId,
                job,
              ]),
            ).values(),
          ];
          const referencedJob = pickBestReferencedJob(candidatePool, candidateText, 'store');
          const referencedJobs = referencedJob
            ? [referencedJob]
            : findStoreReferencedJobs(candidatePool, candidateText);
          const targetReference = candidatePool.find((job) => job.jobId === resolvedJobId);
          // 同一门店的不同工种/用工形式共享地点，不把岗位数量当作门店歧义。
          const sameDestination =
            referencedJobs.some((job) => job.jobId === resolvedJobId) &&
            referencedJobs.every(
              (job) =>
                !!job.storeAddress &&
                job.storeAddress === targetReference?.storeAddress &&
                job.storeName === targetReference?.storeName &&
                job.brandName === targetReference?.brandName &&
                job.cityName === targetReference?.cityName,
            );
          if (
            (explicitReference &&
              (!normalizedIncludes(candidateText, explicitReference) ||
                !targetReference ||
                !matchesExplicitStoreReference(targetReference, explicitReference))) ||
            (referencedJobs.length > 1 && !sameDestination) ||
            (referencedJob && referencedJob.jobId !== resolvedJobId)
          ) {
            return buildToolError({
              errorType: TOOL_ERROR_TYPES.STORE_LOCATION_JOB_REFERENCE_MISMATCH,
              outcome: '岗位与候选人本轮门店指称不一致或不唯一，未发送定位',
              replyInstruction:
                '尚未发送任何定位。按候选人本轮点名的品牌/门店核对下列岗位；唯一确认后改传正确 jobId，' +
                '多个门店同名或只说品牌时先问清具体门店，禁止继续沿用旧焦点或声称位置已发。',
              details: {
                jobId: resolvedJobId,
                referencedJobs: referencedJobs.map(({ jobId, brandName, storeName }) => ({
                  jobId,
                  brandName,
                  storeName,
                })),
              },
            });
          }
          referenceVerified = true;
          const brandName = pickString(matchedJob.basicInfo?.brandName);
          const storeLabel = [brandName, store.storeName].filter(Boolean).join('·');
          const policy = buildJobPolicyAnalysis(matchedJob);
          const interviewAddress = policy.interviewMeta.address;
          const interviewMethod = policy.interviewMeta.method;
          const secondMethod = policy.interviewMeta.secondMethod;
          const nextRound =
            interviewMethod === 'AI面试' && secondMethod
              ? `本轮通过后再等通知参加${secondMethod}。`
              : '';
          const offlineInterview = requiresStoreVisit(interviewMethod);
          const explicitlyAsksForWorkplace = /上班|工作(?:地点|地址)|入职后|工作门店/u.test(
            context.turnInput.currentUserMessage ?? '',
          );
          const ambiguousJourneyQuestion = /地址|位置|定位|导航|怎么走|找不到|搞错|过去|到店/u.test(
            context.turnInput.currentUserMessage ?? '',
          );
          const wantsInterviewDestination =
            destination === 'interview' ||
            (isActiveBooking &&
              !explicitlyAsksForWorkplace &&
              (destination !== 'store' || ambiguousJourneyQuestion));

          if (wantsInterviewDestination && !offlineInterview) {
            if (interviewMethod) {
              const fixedReply = `${storeLabel}本轮是${interviewMethod}，不需要到门店，请按面试通知里的方式参加。${nextRound}`;
              const processRemark = publicAiInterviewRemark(
                interviewMethod,
                policy.normalizedRequirements.interviewRemarkDisplay,
              );
              if (processRemark) {
                return {
                  success: true,
                  jobId: resolvedJobId,
                  destination: 'interview' as const,
                  interviewMethod,
                  interviewAddress: null,
                  locationNotRequired: true,
                  processRemark,
                  secondMethod,
                  _replyRule:
                    '本轮 AI 面试在线完成，不发送到店定位。按岗位公开流程说明后续阶段：若写明通过后再安排线下或店长、电话复试，需说明下一轮等通知。只转述岗位或通知明确的截止时间和安排。',
                };
              }
              return {
                success: true,
                jobId: resolvedJobId,
                destination: 'interview' as const,
                interviewMethod,
                interviewAddress: null,
                locationNotRequired: true,
                _fixedReply: fixedReply,
                _replyRule: '当工具返回 _fixedReply 时必须原样输出',
              };
            }
            return buildToolError({
              errorType: TOOL_ERROR_TYPES.STORE_LOCATION_UNAVAILABLE,
              outcome: '面试形式未明确',
              replyInstruction:
                '岗位没有可核验的面试形式。禁止根据 interviewAddress 猜测为线下面试，也禁止发送任何定位；请调用 request_handoff(cannot_find_store) 确认面试形式。',
              details: {
                jobId: resolvedJobId,
                destination: 'interview',
                interviewMethod: null,
                interviewAddress: null,
              },
            });
          }
          const resolvedDestination = resolveDestination({
            requested: destination,
            isActiveBooking,
            interviewAddress,
            offlineInterview,
            currentUserMessage: context.turnInput.currentUserMessage,
          });
          const interviewLocationSource = interviewAddress
            ? resolveInterviewLocationSource(interviewAddress, store.storeAddress)
            : null;
          const addressConflict = interviewLocationSource === 'custom';

          if (resolvedDestination === 'interview' && !interviewAddress) {
            return buildToolError({
              errorType: TOOL_ERROR_TYPES.STORE_LOCATION_UNAVAILABLE,
              outcome: '岗位未配置面试地址',
              replyInstruction:
                '当前是进行中的面试预约，但岗位未配置可核验的面试地址。不要改发工作门店定位；请调用 request_handoff(cannot_find_store) 让招募经理确认。',
              details: {
                jobId: resolvedJobId,
                destination: resolvedDestination,
                interviewMethod,
                storeAddress: store.storeAddress,
              },
            });
          }

          if (
            !store.storeName ||
            !store.storeAddress ||
            ((resolvedDestination === 'store' || interviewLocationSource === 'same_as_workplace') &&
              (store.latitude == null || store.longitude == null))
          ) {
            return buildToolError({
              errorType: TOOL_ERROR_TYPES.STORE_LOCATION_UNAVAILABLE,
              outcome: '岗位门店定位信息不全',
              replyInstruction:
                '当前岗位缺少完整门店定位（地址或经纬度）。把已知的门店名+地址用文字告诉候选人；' +
                '不要谎称"位置已发"，也不要透露字段缺失这种内部细节。',
              details: {
                jobId: resolvedJobId,
                destination: resolvedDestination,
                interviewMethod,
                storeName: store.storeName,
                storeAddress: store.storeAddress,
                interviewAddress,
              },
            });
          }

          let targetName = store.storeName;
          let targetAddress = store.storeAddress;
          let targetLatitude = store.latitude;
          let targetLongitude = store.longitude;

          if (resolvedDestination === 'interview' && interviewAddress) {
            if (interviewLocationSource === 'same_as_workplace') {
              targetAddress = store.storeAddress;
            } else {
              const storeInfo = matchedJob.basicInfo?.storeInfo as
                | Record<string, unknown>
                | undefined;
              const city = pickString(storeInfo?.storeCityName);
              let geocoded: GeocodeCandidate | null = null;
              if (geocodingService) {
                try {
                  const query = geocodeQueryForInterviewAddress(interviewAddress);
                  const candidates = await geocodingService.searchCandidates(
                    query,
                    city ?? undefined,
                    5,
                  );
                  geocoded = selectInterviewLocationCandidate(query, candidates);
                } catch (error) {
                  logger.warn(
                    `面试地址地理编码失败: jobId=${resolvedJobId}, error=${toErrorMessage(error)}`,
                  );
                }
              }
              if (!geocoded) {
                const fixedReply = `面试地点和工作门店不是同一个地方：工作门店是 ${storeLabel}，这次面试请去 ${interviewAddress}。暂时无法发出可靠的面试定位，我再请同事帮你确认。`;
                const send = (externalRequestId?: string) =>
                  messageSenderService.sendMessage({
                    token: context.session.token,
                    imBotId: context.session.botImId,
                    imContactId: context.session.imContactId,
                    imRoomId: context.session.imRoomId,
                    chatId: context.session.chatId ?? context.session.sessionId,
                    messageType: SendMessageType.TEXT,
                    payload: { text: fixedReply },
                    _apiType: context.session.apiType,
                    externalRequestId,
                  });
                const sent = actions
                  ? await actions.executeMessage(
                      context,
                      ACTION_KIND.MESSAGE_INTERVIEW_ADDRESS,
                      `store:${resolvedJobId}:${resolvedDestination}`,
                      { text: fixedReply },
                      send,
                    )
                  : undefined;
                if (sent && sent.status !== ACTION_STATE.SUCCEEDED)
                  return unresolvedActionReceipt(context, sent, '发送定位', resolvedJobId);
                if (!actions) await send();
                return buildToolError({
                  errorType: TOOL_ERROR_TYPES.STORE_LOCATION_INTERVIEW_GEOCODE_FAILED,
                  outcome: '面试地址无法解析为可靠坐标',
                  replyInstruction:
                    '正确的面试地址已作为文字消息发给候选人。立即调用 request_handoff(cannot_find_store)；不要再输出文本，禁止改发工作门店定位。',
                  details: {
                    jobId: resolvedJobId,
                    destination: resolvedDestination,
                    storeName: store.storeName,
                    storeAddress: store.storeAddress,
                    interviewAddress,
                    addressConflict,
                    fallbackTextSent: true,
                    ...(sent ? actionReceiptFields(sent) : {}),
                  },
                });
              }
              targetName = `面试地点·${geocoded.poiName || geocoded.formattedAddress}`;
              targetAddress = interviewAddress;
              targetLatitude = geocoded.latitude;
              targetLongitude = geocoded.longitude;
            }
          }

          const send = (externalRequestId?: string) =>
            messageSenderService.sendMessage({
              token: context.session.token,
              imBotId: context.session.botImId,
              imContactId: context.session.imContactId,
              imRoomId: context.session.imRoomId,
              chatId: context.session.chatId ?? context.session.sessionId,
              messageType: SendMessageType.LOCATION,
              payload: {
                accuracy: 15,
                address: targetAddress,
                latitude: targetLatitude,
                longitude: targetLongitude,
                name: targetName,
              },
              _apiType: context.session.apiType,
              externalRequestId,
            });
          const sent = actions
            ? await actions.executeMessage(
                context,
                ACTION_KIND.MESSAGE_LOCATION,
                `store:${resolvedJobId}:${resolvedDestination}`,
                {
                  address: targetAddress,
                  latitude: targetLatitude,
                  longitude: targetLongitude,
                  name: targetName,
                },
                send,
              )
            : undefined;
          if (sent && sent.status !== ACTION_STATE.SUCCEEDED)
            return unresolvedActionReceipt(context, sent, '发送定位', resolvedJobId);
          if (!actions) await send();

          logger.log(
            `门店定位发送成功: jobId=${resolvedJobId}, store=${store.storeName}, session=${context.session.sessionId}`,
          );

          const floorHint = extractFloorHint(targetAddress);
          const bookingGuide = isActiveBooking ? '' : '要去门店前得先报名约面，我帮你登记。';
          const interviewModeGuide =
            interviewMethod && !offlineInterview
              ? `这岗本轮是${interviewMethod}，本轮不用到店面试。${nextRound}`
              : isActiveBooking && offlineInterview
                ? '别走错。'
                : '';
          const fixedReply =
            `${storeLabel}：` +
            (resolvedDestination === 'interview'
              ? addressConflict
                ? `面试地点和工作门店不是同一个地方：工作门店是 ${store.storeName}，这次面试请去 ${interviewAddress}。面试定位我发你了，请按这个导航，不要按工作门店地址前往面试。`
                : `面试定位我发你了，你点开就能看导航。${floorHint ? `面试地点在 ${floorHint}。` : ''}`
              : isActiveBooking
                ? `门店位置我发你了，你点开就能看导航。${floorHint ? `门店在 ${floorHint}。` : ''}`
                : `门店位置发你了，方便看距离；`) +
            bookingGuide +
            (!isActiveBooking && resolvedDestination === 'store' && floorHint
              ? `门店在 ${floorHint}。`
              : '') +
            interviewModeGuide;

          return {
            ...(sent ? actionReceiptFields(sent) : {}),
            success: true,
            jobId: resolvedJobId,
            destination: resolvedDestination,
            interviewMethod,
            storeName: store.storeName,
            storeAddress: store.storeAddress,
            interviewAddress,
            interviewLocationSource,
            addressConflict,
            sentAddress: targetAddress,
            latitude: targetLatitude,
            longitude: targetLongitude,
            floorHint,
            _fixedReply: fixedReply,
            _replyRule:
              '当工具返回 _fixedReply 时，必须原样输出 _fixedReply 的内容作为本轮完整回复',
          };
        } catch (error) {
          const message = toErrorMessage(error);
          logger.error(`门店定位发送失败: jobId=${resolvedJobId}, error=${message}`);
          return buildToolError({
            errorType: TOOL_ERROR_TYPES.STORE_LOCATION_SEND_FAILED,
            outcome: '门店定位发送失败',
            replyInstruction: isActiveBooking
              ? '预约场景下定位发送失败。禁止改发工作门店定位或说“地址没错”；请调用 request_handoff(cannot_find_store) 确认面试地点。'
              : referenceVerified
                ? '门店定位发送失败。不要把异常信息原文转述给候选人；重新核对岗位的工作门店地址后用文字告知。'
                : '尚未核实候选人本轮点名的门店，禁止沿用旧焦点给出地址。先澄清品牌和具体门店，唯一确认后再查询地址；不要转述异常信息。',
            details: { jobId: resolvedJobId, reason: message },
          });
        }
      },
    });
}
