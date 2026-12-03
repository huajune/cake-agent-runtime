import type { JobListQueryRecord } from '@memory/short-term/short-term.types';
import type { StoredScheduleConstraint } from '@resolution/schedule/types';
import type { TurnHints } from '@resolution/turn-hints/turn-hint.types';
import type { BrandResolution, SessionBrandRef } from '@resolution/brand/brand-resolution.types';
import type { CandidateCollectedField, CandidateFieldKey } from '@resolution/candidate/types';
import type {
  FinalizedVisualFactSheet,
  VisualFactEntry,
  VisualSheetIndex,
} from '@resolution/signal/visual';
import type { LaborFormIntentDecision } from '@resolution/labor-form';
import type { RecommendedJobSummary } from '@resolution/job/types';
import type { PostBookingGroupInviteOutcome } from '@tools/invite/post-booking-group-invite';

/** 本轮 geocode 成功解析的锚点记录。 */
export interface GeocodeResolvedAnchor {
  longitude: number;
  latitude: number;
  areaLevelQuery: boolean;
  areaName: string | null;
  /** 已解析到这组坐标的地名，供查岗范围对账。 */
  referenceText?: string;
  city: string | null;
}

/**
 * 本轮工具确权的候选人城市；轮末由 memory 收编（saveToolAttestedCity 经裁决写 pref.city）。
 *
 * **单值后写覆盖**，但按证据强度设了一道例外：
 * `location_share`（候选人人在哪，真实位置）强于 `geocode_unique`（模型查了哪，文本解析）——
 * prep 的定位分享 seed 恒在最前、工具轮 geocode 在后，纯时序定胜负会让"候选人先发定位、
 * 模型又对另一城市地址 geocode 成功"的轮次以后者入档。同源异城（模型连续 geocode 多地）
 * 维持 last-write-wins：属正常探索，最后一次最接近意图。
 */
export interface CityAttestation {
  city: string;
  district?: string | null;
  evidence: string;
  source: 'geocode_unique' | 'location_share';
  /**
   * geocode 以 city=null 全国搜索得到的 unique（模型没传 city 或传入 city 无出处被忽略）。
   * 这种确权只是「该地名全国唯一」，不是候选人在该城市的证据：轮末入档只记 medium，
   * 不得压过候选人亲口陈述（BadCase 复核 [17]：全国搜「王府井」写入 pref.city=北京 high）。
   */
  nationwideSearch?: boolean;
}

/**
 * 一次地理解析事件（坐标 + 可选城市确权）；recordGeoResolution 的入参。
 * city 为空时只登记 anchor，不产生 attestation——这条不变式由组合方法统一维护。
 */
export interface GeoResolutionRecord extends GeocodeResolvedAnchor {
  district?: string | null;
  /** attestation 的证据文本；city 非空时必填。 */
  evidence?: string;
  source: CityAttestation['source'];
  /** 见 CityAttestation.nationwideSearch。 */
  nationwideSearch?: boolean;
}

/** geocode 使用的本轮可信位置锚点。 */
export interface GeocodeLocationAnchor {
  city?: string;
  districts: string[];
  source: 'current_user' | 'human_agent' | 'session_memory';
  referenceText?: string;
  evidence: string;
}

export interface TurnVisualSnapshot {
  /** 所有可见消息的当前视觉事实，同 ID 重写覆盖。 */
  readonly byMessageId: ReadonlyMap<string, VisualFactEntry>;
  /** 当前回合发生过写入的消息，仅供轮末和 Repair 取增量。 */
  readonly factSheets: readonly VisualFactEntry[];
  readonly sheetsByContent: VisualSheetIndex;
  readonly allSheets: readonly FinalizedVisualFactSheet[];
  readonly brandResolutions: ReadonlyArray<{
    messageId: string;
    resolutions: BrandResolution[];
  }>;
}

export interface TurnGeoSnapshot {
  readonly anchors: readonly GeocodeResolvedAnchor[];
  readonly cityAttestation: CityAttestation | undefined;
  readonly signalCities: ReadonlySet<string>;
}

/**
 * 本轮岗位召回的规范化最小载荷。
 *
 * 生产者在 job-list 边界已把海绵响应投影成 RecommendedJobSummary；该形状覆盖 jobId
 * 出处闸、轮末候选池和抽取提示词的字段并集，不允许把海绵原始岗位结构泄入账本。
 */
export type TurnFetchedJob = RecommendedJobSummary;

/** 本人表单已核验的公开工期/班次答案；有出处不等于候选人声明了排他性限制。 */
export interface VerifiedCollectionAnswer {
  readonly id: string;
  readonly jobId: number;
  readonly labelId: number;
  readonly labelTitle: string;
  readonly value: string;
  readonly quote: string;
}

export interface ToolBookingWorkOrderRef {
  workOrderId: number;
  jobId: number | null;
  /**
   * active_booking：蛋糕自建（AI 建单或指针路径）；out_of_band：供应商后台建单（signupSource=SUPPLIER）
   * 或旧带外查询路径。仅可信指针允许省略 ownedByCandidate。
   */
  source: 'active_booking' | 'out_of_band';
  /** 海绵 signupSource；快照路径必有，指针路径为 undefined。 */
  signupSource?: 'AI' | 'SUPPLIER' | null;
  /**
   * 本人校验：海绵登记姓名与会话/档案姓名一致。true 视同自有工单（取消/改约放行、排提醒）；
   * false 只渲染；undefined 表示该引用来自指针路径（归属由 active_booking 保证）。
   */
  ownedByCandidate?: boolean;
  brandName?: string | null;
  jobName?: string | null;
  /** 海绵 `yyyy-MM-dd HH:mm`；等通知单为 null。 */
  interviewTime?: string | null;
  signUpTime?: string | null;
  /**
   * 门店所在城市（岗位详情 storeInfo.storeCityName）；只在本轮加载了预约地址详情时有值。
   * 城市出处门（invite/geocode）据此把在途预约门店城市当作候选人所在城市的一档证据。
   */
  storeCity?: string | null;
}

/** 报名已成功但海绵暂未返回工单号时，仍可为本人确认该岗位。 */
type BookingConfirmationInput = Partial<ToolBookingWorkOrderRef> &
  Required<Pick<ToolBookingWorkOrderRef, 'jobId' | 'ownedByCandidate'>>;

export interface TurnJobsSnapshot {
  readonly confirmedBookings: readonly Readonly<BookingConfirmationInput>[];
  readonly fetchedJobs: readonly TurnFetchedJob[];
  /** prep 时刻的当前焦点岗位；供本轮工具与轮末抽取共享同一上下文快照。 */
  readonly currentFocusJob: RecommendedJobSummary | null;
  /**
   * 本轮 precheck 校验通过的岗位（工具确权焦点）。轮末写入 currentFocusJob，不依赖回复文本
   * 投影：会话候选池过期（7d）后文本投影无从匹配，此前 precheck 连跑多轮焦点仍为空，出站守卫
   * 因焦点未知只能落 observe。同轮多次 precheck 取最后一次。
   */
  readonly attestedFocusJob: RecommendedJobSummary | null;
  readonly lastQuery?: Pick<JobListQueryRecord, 'signature' | 'resultCount' | 'areaName'>;
  readonly invalidatedJobIds: readonly number[];
  /** 已通过本轮原话校验的班次条件，保留撤销值供同轮后续查询沿用。 */
  readonly scheduleConstraint?: StoredScheduleConstraint;
  /** precheck 在本轮读取或验证过的表单答案；只供后续工具引用。 */
  readonly collectionAnswers?: readonly VerifiedCollectionAnswer[];
  /** undefined 表示本轮尚未尝试预约；false 仅表示预约工具明确失败。 */
  readonly bookingSucceeded: boolean | undefined;
  /** 本轮已确认报名成功的具体岗位，供后续定位等工具使用；不因另一次报名失败而清空。 */
  readonly confirmedBookingJobIds: readonly number[];
  /**
   * 报名成功后由运行时执行的拉群结果（PRD R3）。booking 工具写入；`invite_to_group`
   * 同轮据此短路，不重复邀请。undefined 表示本轮没有走过报名后拉群。
   */
  readonly postBookingGroupInvite?: PostBookingGroupInviteOutcome;
  /** 本轮 precheck 已收到提交前复述确认的岗位；booking 只消费这一回合凭据。 */
  readonly collectionReadyJobId?: number;
  readonly jobListExecuted: boolean;
  /**
   * 本轮工具核验到的候选人在约工单号：改约工具核验的工单，或 precheck 岗位详情查不到时
   * 命中的在途预约（booked_job_unverifiable）。request_handoff(modify_appointment) 优先用它。
   */
  readonly resolvedWorkOrderId?: number;
  /** 与 resolvedWorkOrderId 成对：该工单所属岗位（precheck 命中时写入；改约工具换工单时清空）。 */
  readonly resolvedJobId?: number;
}

export interface TurnFactsSnapshot {
  readonly turnHints: TurnHints | null;
  /** prep 时刻唯一一次 labor-form 规则轨判定；轮末 shadow 对照复用，禁止重跑。 */
  readonly laborFormIntent: LaborFormIntentDecision;
  readonly collectedFields: Readonly<Partial<Record<CandidateFieldKey, CandidateCollectedField>>>;
}

export interface TurnLedgerSnapshot {
  readonly currentCandidateBrand: SessionBrandRef | null;
  /** 标准品牌名经 normalizeBrandNameForComparison 归一的提及集合；null 表示来源不完整。 */
  readonly mentionedBrands: ReadonlySet<string> | null;
  readonly visual: TurnVisualSnapshot;
  readonly geo: TurnGeoSnapshot;
  readonly jobs: TurnJobsSnapshot;
  readonly facts: TurnFactsSnapshot;
}

/**
 * 回合账本：agent 运行时拥有实例，工具只借阅只读视图与显式追加方法。
 * 列表没有可写出口；所有变更都经 record* / mark*，轮末以 drain() 快照交档。
 */
export interface TurnLedger extends TurnLedgerSnapshot {
  /** 用开轮已加载的海绵品牌目录解释查岗签名中的 ID。 */
  lookupBrandName(brandId: number): string | undefined;
  /** 只接收本会话新召回的真实业务文本；工具参数、教学及错误回显不得登记。 */
  recordMentionedBrands(texts: readonly string[]): void;
  recordVisualFacts(
    sheet: FinalizedVisualFactSheet,
    meta: { messageId: string; content?: string },
  ): void;
  recordImageBrands(resolutions: BrandResolution[], meta: { messageId: string }): void;
  /**
   * 一次地理解析事件的唯一登记入口：内部完成 anchor 追加 + city 非空时的 attestation 写入。
   *
   * anchor（坐标+精度，轮内工作集）与 cityAttestation（城市+证据，轮末落档）是同一事件对
   * 两个消费域的投影，字段集几乎不重叠、生命周期相反——分开存是对的，但"先 anchor 后
   * attestation""坐标有效但 city 为空只记 anchor"两条不变式此前由每个调用点各自维护，
   * 新增解析入口时容易漏记一半。
   */
  recordGeoResolution(input: GeoResolutionRecord): void;
  /** @internal 细粒度出口；生产代码一律走 recordGeoResolution，仅供组合方法与测试使用。 */
  recordGeocodeAnchor(anchor: GeocodeResolvedAnchor): void;
  /** @internal 同上。写入按 CityAttestation 注释的证据强度优先级裁决。 */
  recordCityAttestation(attestation: CityAttestation): void;
  recordConfirmedBooking(booking: BookingConfirmationInput): void;
  recordBookingAttempt(succeeded: boolean): void;
  recordPostBookingGroupInvite(outcome: PostBookingGroupInviteOutcome): void;
  markCollectionReady(jobId: number | undefined): void;
  markJobListExecuted(): void;
  recordResolvedWorkOrder(input: { workOrderId: number; jobId?: number }): void;
  recordFetchedJobs(jobs: TurnFetchedJob[]): void;
  recordJobListQuery(query: NonNullable<TurnJobsSnapshot['lastQuery']>): void;
  recordScheduleConstraint(constraint: StoredScheduleConstraint): void;
  /** 原子替换同一岗位的答案，清空/更正/契约刷新不会留下旧引用。 */
  recordCollectionAnswers(jobId: number, answers: readonly VerifiedCollectionAnswer[]): void;
  markJobInvalidated(jobId: number): void;
  /** precheck 校验通过（海绵查得到岗位）时登记工具确权焦点；只接收真实海绵岗位的投影。 */
  recordAttestedFocusJob(job: RecommendedJobSummary): void;
  drain(): TurnLedgerSnapshot;
}
