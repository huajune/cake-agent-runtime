import { z } from 'zod';

/** 岗位查询请求参数 */
export interface JobListQueryParams {
  cityNameList?: string[];
  regionNameList?: string[];
  brandAliasList?: string[];
  storeNameList?: string[];
  /** 岗位名称模糊匹配（对整条 jobName 子串匹配，jobName 形如「品牌-门店-工种-用工形式」，故传门店名/地标即可按门店模糊召回） */
  searchJobName?: string;
  jobCategoryList?: string[];
  brandIdList?: number[];
  projectNameList?: string[];
  projectIdList?: number[];
  jobIdList?: number[];
  /** 结算周期名称列表（取 salary_period 字典名称，如 日结算/周结算/月结算/半月结/完结） */
  salaryPeriodNameList?: string[];
  /** 是否仅查询可报名岗位；不传时海绵侧默认为 true */
  onlySignableJobs?: boolean;
  pageNum?: number;
  pageSize?: number;
  sort?: string;
  sortField?: string;
  location?: JobListLocation;
  options?: JobListOptions;
  /**
   * 请求 workTime 时，班次契约不合法岗位的本地处理方式（不下发海绵）。
   * - reject（默认）：任一岗位不合法即整次抛 WorkTimeContractError；
   * - skip：剔除不合法岗位，其余照常返回，剔除明细见 JobListResult.skippedInvalidWorkTime。
   * 候选人查岗与核对（duliday_job_list）、群推送、数据体检都用 skip 逐岗隔离；两种方式都不补值、
   * 不猜测班次，响应结构契约错误始终整次抛错。
   */
  invalidWorkTime?: 'reject' | 'skip';
}

export interface JobListLocation {
  longitude?: number;
  latitude?: number;
  range?: number;
}

export interface JobListOptions {
  includeBasicInfo?: boolean;
  includeJobSalary?: boolean;
  includeWelfare?: boolean;
  includeHiringRequirement?: boolean;
  includeWorkTime?: boolean;
  includeInterviewProcess?: boolean;
}

/**
 * 岗位基础信息（从 API 返回中提取的常用字段）
 *
 * ⚠️ 现网（海绵 ai/api/job/list）实测：basicInfo 顶层**不返回** requirementNum / minAge /
 * maxAge / storeName / storeAddress / cityName / regionName。它们的真实位置：
 *  - minAge / maxAge → hiringRequirement.basicPersonalRequirements.{minAge,maxAge}
 *  - storeName / storeAddress / 城市 / 大区 → basicInfo.storeInfo.{storeName,storeAddress,storeCityName,storeRegionName}
 *  - requirementNum（招聘人数）→ 当前接口无此字段
 * 下列声明保留仅为前向兼容（万一上游补回）+ 历史 fixture，**不要据此从 basicInfo 顶层取值**。
 */
export interface JobBasicInfo {
  jobId: number;
  jobName?: string;
  jobNickName?: string;
  jobCategoryName?: string;
  jobContent?: string;
  /** 用工形式，新契约仅 兼职/全职 两值；细分见 partTimeJobType */
  laborForm?: string;
  /** 兼职类型（laborForm=兼职 时的细分）：寒假工 / 暑假工 / 小时工 */
  partTimeJobType?: string;
  /**
   * 合作模式，海绵下发固定枚举全称：`业务流程外包(BPO)` / `招聘流程外包(RPO)`（老数据为空）。
   * 生产实测只有这两个取值；渲染层按固定值判断，不做模糊匹配，未知取值不输出结论并告警。
   *
   * 决定**发薪主体**与**签约主体**，是这两类高频咨询能否自答的唯一依据：
   * - BPO：独立客发薪；与独立客签约，形式为灵活用工协议（不签劳动合同）
   * - RPO：客户（品牌方）发薪；与客户签合同，可直接答，但不得自行升格成"劳动合同"
   *
   * ⚠️ 商业内部术语，**严禁对候选人提及 "BPO/RPO/合作模式/外包" 字样**，只用它推出结论。
   * 字段为空（发布前数据 / 未回填）时按"无依据"处理，两类问题一律转人工。
   */
  cooperationMode?: string;
  /** @deprecated 现网不返回，见上方说明 */
  requirementNum?: number;
  /** @deprecated 现网在 hiringRequirement.basicPersonalRequirements.minAge */
  minAge?: number;
  /** @deprecated 现网在 hiringRequirement.basicPersonalRequirements.maxAge */
  maxAge?: number;
  /** @deprecated 现网在 storeInfo.storeName */
  storeName?: string;
  /** @deprecated 现网在 storeInfo.storeAddress */
  storeAddress?: string;
  storeInfo?: Record<string, unknown>;
  brandName?: string;
  /** @deprecated 现网在 storeInfo.storeCityName */
  cityName?: string;
  /** @deprecated 现网在 storeInfo.storeRegionName */
  regionName?: string;
  [key: string]: unknown;
}

const UnknownRecordSchema = z.object({}).catchall(z.unknown());
const NullableOptionalStringSchema = z.string().nullish();
const NullableOptionalNumberSchema = z.number().nullish();

export const JobBasicInfoSchema = z
  .object({
    jobId: z.number().int(),
    jobName: NullableOptionalStringSchema,
    jobNickName: NullableOptionalStringSchema,
    jobCategoryName: NullableOptionalStringSchema,
    jobContent: NullableOptionalStringSchema,
    laborForm: NullableOptionalStringSchema,
    partTimeJobType: NullableOptionalStringSchema,
    // 海绵 新增；nullish 保证发布前的老数据（无此键）照样通过校验。
    cooperationMode: NullableOptionalStringSchema,
    requirementNum: NullableOptionalNumberSchema,
    minAge: NullableOptionalNumberSchema,
    maxAge: NullableOptionalNumberSchema,
    storeName: NullableOptionalStringSchema,
    storeAddress: NullableOptionalStringSchema,
    storeInfo: UnknownRecordSchema.nullish(),
    brandName: NullableOptionalStringSchema,
    cityName: NullableOptionalStringSchema,
    regionName: NullableOptionalStringSchema,
  })
  .catchall(z.unknown());

/**
 * 岗位详情（包含薪资、福利等可选信息）。
 *
 * 各分区真实字段形态以 tests/fixtures/sponge-jobs/jobs.json（2026-09-20 现网脱敏样例）为准；
 * 「海绵下发但蛋糕未读」的字段清单见同目录 unread-fields.allowlist.json，
 * 由 tests/tools/job-list/sponge-unread-fields.spec.ts 与源码持续比对。
 */
export interface JobInterviewSupplementItem {
  interviewSupplementId?: number | null;
  interviewSupplement?: string | null;
  InterviewSupplementId?: number | null;
  InterviewSupplement?: string | null;
  [key: string]: unknown;
}

export interface JobInterviewProcess {
  interviewSupplement?: JobInterviewSupplementItem[] | null;
  [key: string]: unknown;
}

export interface JobDetail {
  basicInfo?: JobBasicInfo;
  jobSalary?: Record<string, unknown>;
  welfare?: Record<string, unknown>;
  hiringRequirement?: Record<string, unknown>;
  workTime?: Record<string, unknown>;
  interviewProcess?: JobInterviewProcess | Record<string, unknown>;
  [key: string]: unknown;
}

const JobInterviewSupplementItemSchema = z
  .object({
    interviewSupplementId: z.number().nullish(),
    interviewSupplement: z.string().nullish(),
    InterviewSupplementId: z.number().nullish(),
    InterviewSupplement: z.string().nullish(),
  })
  .catchall(z.unknown());

const JobInterviewProcessSchema = z
  .object({
    interviewSupplement: z.array(JobInterviewSupplementItemSchema).nullish(),
  })
  .catchall(z.unknown());

export const JobDetailSchema = z
  .object({
    basicInfo: JobBasicInfoSchema.nullish(),
    jobSalary: UnknownRecordSchema.nullish(),
    welfare: UnknownRecordSchema.nullish(),
    hiringRequirement: UnknownRecordSchema.nullish(),
    workTime: UnknownRecordSchema.nullish(),
    interviewProcess: JobInterviewProcessSchema.nullish(),
  })
  .catchall(z.unknown());

/** invalidWorkTime=skip 时被剔除的岗位：班次数据违反契约，需海绵修数据。 */
export interface InvalidWorkTimeJob {
  jobId: number | null;
  brandName: string | null;
  reason: string;
}

/** 岗位查询响应 */
export interface JobListResult {
  jobs: JobDetail[];
  /** 海绵报告的总数，包含被 skip 剔除的岗位。 */
  total: number;
  /** 仅 invalidWorkTime=skip 时返回（可能为空数组）。 */
  skippedInvalidWorkTime?: InvalidWorkTimeJob[];
}

export const JobListApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        result: z.array(JobDetailSchema),
        total: z.number().int().nonnegative(),
      })
      .nullish(),
  })
  .passthrough();

/** 品牌列表 API 原始响应项 */
export interface RawBrandItem {
  /** 品牌ID（海绵2.0 新增） */
  id?: number;
  name: string;
  aliases: string[];
  projectIdList: number[];
}

export const RawBrandItemSchema = z.object({
  id: z.number().nullish(),
  name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  projectIdList: z.array(z.number()).default([]),
});

/** 品牌（精简，供事实提取使用） */
export interface BrandItem {
  /** 品牌ID（海绵2.0 新增；旧响应缺失时为空） */
  id?: number;
  name: string;
  aliases: string[];
}

export const BrandListApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        result: z.array(RawBrandItemSchema).default([]),
        total: z.number().nullish(),
      })
      .optional(),
  })
  .passthrough();

/** 面试名单查询参数 */
export interface InterviewScheduleParams {
  /** 面试开始时间 YYYY-MM-DD HH:mm:ss */
  interviewStartTime: string;
  /** 面试结束时间 YYYY-MM-DD HH:mm:ss */
  interviewEndTime: string;
  /** 城市名称 */
  cityName?: string;
  /** 品牌名称 */
  brandName?: string;
  /** 页码，默认 1 */
  pageNum?: number;
  /** 每页条数，默认 100 */
  pageSize?: number;
}

/** 面试名单响应项 */
export interface InterviewScheduleItem {
  /** 候选人姓名 */
  name: string;
  /** 候选人电话 */
  phone: string;
  /** 候选人性别（"男"/"女"），上游缺失时为空 */
  gender?: string;
  /** 候选人年龄，上游缺失时为空 */
  age?: number;
  /** 面试时间 YYYY-MM-DD HH:mm */
  interviewTime: string;
  /** 应聘岗位 */
  jobName: string;
  /** 面试门店 */
  storeName: string;
  /** 所属品牌 */
  brandName: string;
}

export const InterviewScheduleItemSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(1),
  gender: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined),
  age: z
    .number()
    .nullish()
    .transform((value) => value ?? undefined),
  interviewTime: z.string().min(1),
  jobName: z.string().min(1),
  storeName: z.string().min(1),
  brandName: z.string().min(1),
});

/** 面试名单查询结果 */
export interface InterviewScheduleResult {
  interviews: InterviewScheduleItem[];
  total: number;
}

/** 面试预约请求参数 */
export interface InterviewBookingParams {
  jobId: number;
  /** 面试时间；无面试时段（等通知）岗位不传，stripNullish 会将其从 payload 中剔除 */
  interviewTime?: string;
  /** 实时契约字段值；身份字段与动态字段全部经此列表提交。 */
  labelList: InterviewBookingLabelValue[];
}

/** 选项型标签的提交选项：单选传一个，多选可传多个；optionLabel 服务端按编码自查，可不传。 */
export interface InterviewBookingLabelOption {
  optionCode: string;
  optionLabel?: string;
}

export interface InterviewBookingLabelValue {
  labelId: number;
  /** 选项型字段只传 options。 */
  options?: InterviewBookingLabelOption[];
  /** TEXT / FILE 字段只传 value。 */
  value?: string;
}

export interface UploadAttachmentFromUrlParams {
  fileUrl: string;
  fileName?: string;
}

export interface UploadAttachmentResult {
  fileName: string;
  cloudStorageKey: string;
}

export interface InterviewBookingApplyErrorItem {
  labelId?: number;
  field?: string;
  msg: string;
}

/** 海绵已核实的重复报名拒绝类型，不依赖未确认的返回码。 */
export const DUPLICATE_SIGNUP_REASON = {
  ALREADY_REGISTERED: 'already_registered',
  OWNERSHIP_REVIEW: 'ownership_review',
} as const;
export type DuplicateSignupReason =
  (typeof DUPLICATE_SIGNUP_REASON)[keyof typeof DUPLICATE_SIGNUP_REASON];

/** 面试预约响应 */
export interface InterviewBookingResult {
  success: boolean;
  duplicateSignupReason?: DuplicateSignupReason;
  code?: number;
  message?: string;
  notice?: string | null;
  applyErrorList?: InterviewBookingApplyErrorItem[] | null;
  /**
   * 海绵工单 ID（预约成功时返回）。
   *
   * 这里携带真正的 workOrderId，供 active_booking 指针与
   * ops_events(booking.succeeded) 使用。
   */
  workOrderId?: number | null;
  /**
   * 海绵网关响应头里的链路追踪 ID（取不到为 null）。
   *
   * 预约失败时透传到「面试预约失败」告警卡片，方便后端凭此查海绵侧日志排障。
   */
  traceId?: string | null;
}

export const InterviewBookingLabelValueSchema = z
  .object({
    labelId: z.number().int(),
    options: z
      .array(z.object({ optionCode: z.string().min(1), optionLabel: z.string().optional() }))
      .min(1)
      .optional(),
    value: z.string().min(1).optional(),
  })
  .superRefine((item, context) => {
    if (Boolean(item.options) === Boolean(item.value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'options 与 value 必须且只能提供一个',
      });
    }
  });

export const InterviewBookingApplyErrorItemSchema = z.object({
  labelId: z.number().int().optional(),
  field: z.string().min(1).optional(),
  msg: z.string().min(1),
});

export const InterviewBookingApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        notice: z.string().nullable().optional(),
        // 网关新 entryUser 打回清单键名为 errorList（实测 0827，条目含 labelId/disclosure/field/msg）；
        // applyErrorList 是旧域键名，留作过渡期兜底。
        errorList: z.array(InterviewBookingApplyErrorItemSchema).nullable().optional(),
        applyErrorList: z.array(InterviewBookingApplyErrorItemSchema).nullable().optional(),
        // 预约成功时海绵返回的工单对象。int64，可能以 number 或 string 形式下发，
        // 统一 coerce 成 number；缺失时为 null（不阻断解析）。
        workOrder: z
          .object({
            workOrderId: z.coerce.number().int().nullable().optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();

export const UploadAttachmentApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        fileName: z.string(),
        cloudStorageKey: z.string().min(1),
      })
      .nullable()
      .optional(),
  })
  .passthrough();

export const InterviewScheduleApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        result: z.array(InterviewScheduleItemSchema).default([]),
      })
      .optional(),
  })
  .passthrough();

// ==================== 观远BI 类型 ====================

/** 观远BI 订单查询参数 */
export interface BIOrderQueryParams {
  startDate?: string;
  endDate?: string;
  /** BI 的“城市”字段，不是“订单所属地区”字段 */
  cityName?: string;
  companyName?: string;
  orderStatus?: BIOrderStatusCode;
  sortBy?: string;
  sortOrder?: 'ASC' | 'DESC';
  refreshBeforeQuery?: boolean;
}

/** 观远BI 订单（行式对象） */
export type BIOrder = Record<string, unknown>;

/** 观远BI 字段名常量 */
export const BI_FIELD_NAMES = {
  COMPANY_NAME: '所属企业',
  CITY: '城市',
  ORDER_DATE: '订单归属日期',
  ORDER_STATUS: '订单状态',
  STORE_NAME: '订单所属门店',
  STORE_ADDRESS: '门店地址',
  BIG_REGION: '大区归属',
  ORDER_REGION: '订单所属地区',
  SERVICE_DATE: '订单计划时间',
  SERVICE_CONTENT: '服务内容',
  EXPECTED_REVENUE: '预计收入',
  SHARE_LINK: '分享链接',
  SHARE_TEXT: '分享文案',
} as const;

/** 观远BI 订单状态（BI API 返回和过滤均使用中文值） */
export const BI_ORDER_STATUS = {
  PENDING_ACCEPTANCE: '待接受',
  IN_PROGRESS: '进行中',
  PENDING_INSPECTION: '待验收',
  INSPECTED: '已验收',
  CONFIRMED: '已确认',
  REJECTED: '已拒绝',
  CANCELED: '已取消',
} as const;

export type BIOrderStatusCode = (typeof BI_ORDER_STATUS)[keyof typeof BI_ORDER_STATUS];

/** 观远BI 过滤类型 */
export const BI_FILTER_TYPES = {
  GREATER_EQUAL: 'GE',
  LESS_EQUAL: 'LE',
  EQUAL: 'EQ',
  CONTAINS: 'CONTAINS',
} as const;

// ==================== 海绵工单查询 signup/list ====================

/**
 * 海绵工单查询参数（POST ${SPONGE_API_BASE_URL}/ai/api/workorder/signup/list）。
 *
 * 两条硬约束：
 * 1. 必须按候选人定位：workOrderId / phone 至少传一个（没有"全局列出所有工单"的查法）。
 * 2. 响应是该候选人**全部**工单列表 → 用 workOrderId 定位时仍要在 workOrders[] 里挑出目标那条。
 */
/**
 * 工单查询的请求级护栏。
 * - `timeoutMs`：单次超时（缺省走 fetchWithTimeout 的 20s；每轮 prepare 的预约快照必须收紧到 3s）。
 * - `allowDefaultToken`：false 时托管账号没配 token 直接抛错，禁止回退 DULIDAY_API_TOKEN
 *   （跨账号污染防线：默认 token 查到的是别家账号的工单）。
 */
export interface SignupWorkOrdersRequestOptions {
  timeoutMs?: number;
  allowDefaultToken?: boolean;
}

export interface SignupWorkOrdersParams {
  /** 定位键：定位到某候选人；与 phone 至少传一个 */
  workOrderId?: number;
  /** 定位键：定位到某候选人；与 workOrderId 至少传一个 */
  phone?: string;
  /**
   * 是否只返回当前供应商账号（Duliday-Token 对应账号）提交的工单（海绵 2026-09-22 新契约）。
   * 缺省不传，由海绵按默认口径返回；带外对账需要跨账号查重时显式传 false。
   */
  onlyCurrentAccount?: boolean;
  queryParam?: {
    signUpStartTime?: string;
    signUpEndTime?: string;
    interviewPassStartTime?: string;
    interviewPassEndTime?: string;
    /** 海绵查询枚举；不能直接使用响应 currentStatus 的中文展示文案。 */
    currentStatus?: string[];
  };
}

/** 当前供应商账号提交的工单查询参数（POST /ai/api/workorder/signup/self/list）。 */
export interface SelfSignupWorkOrdersParams {
  queryParam?: SignupWorkOrdersParams['queryParam'];
}

/**
 * 当前供应商账号工单分页查询参数（POST /ai/api/workorder/signup/self/list/v2，海绵 2026-09-22 新增）。
 * 带外对账补偿扫描用它按 signupSource 计数；运营日报仍用老 self/list。
 */
export interface SelfSignupWorkOrdersV2Params {
  pageNum: number;
  pageSize: number;
  queryParam?: SignupWorkOrdersParams['queryParam'];
}

/** 已知的工单报名来源取值：`AI` 为蛋糕自己报的，`SUPPLIER` 为供应商后台手工报的（带外工单）。 */
export const KNOWN_SIGNUP_WORK_ORDER_SOURCES = ['AI', 'SUPPLIER'] as const;

/**
 * 工单报名来源（海绵 2026-09-22 新契约）。类型保留 string：海绵后续加值时读取方按未知来源处理，
 * 不能因为枚举外取值让 schema 失败；判定时用 KNOWN_SIGNUP_WORK_ORDER_SOURCES 收窄。
 */
export type SignupWorkOrderSource = string;

/** 工单操作日志行（海绵 2026-09-22 新契约）；operationType 编码全集待实测，读取方按字符串容缺。 */
export interface SignupWorkOrderOperationLog {
  operationTime?: string | null;
  operationType?: string | number | null;
  operationName?: string | null;
}

/** 单个工单（候选人维度响应的 workOrders[] 元素）。 */
export interface SignupWorkOrderItem {
  workOrderId: number;
  /** self/list 可能把候选人信息下发在工单行上；signup/list 通常下发在顶层。 */
  candidateName?: string | null;
  phone?: string | null;
  /** 报名来源；老版本响应无此字段，读取方必须容缺。 */
  signupSource?: SignupWorkOrderSource | null;
  /** 报名来源中文名（如「AI」「供应商」）。 */
  signupSourceName?: string | null;
  /** 工单操作日志（时间、类型编码、类型名）；老版本响应无此字段。 */
  operationLogs?: SignupWorkOrderOperationLog[] | null;
  signUpTime?: string | null;
  /**
   * 当前约面时间（yyyy-MM-dd HH:mm，与海绵约定新增下发）。
   * 复聊到点核验用它比对改期（后台改时间也能发现）；老版本响应无此字段，读取方必须容缺。
   */
  interviewTime?: string | null;
  /** 面试通过时间；非空即视为"面试成功"（interview.passed 判定依据）。 */
  interviewPassTime?: string | null;
  brandId?: number | null;
  brandName?: string | null;
  companyId?: number | null;
  companyName?: string | null;
  projectId?: number | null;
  projectName?: string | null;
  jobId?: number | null;
  jobBasicInfoId?: number | null;
  jobName?: string | null;
  /** 当前状态中文；全集与语义子集见 SIGNUP_WORK_ORDER_STATUSES。 */
  currentStatus?: string | null;
  workOrderStatus?: number | string | null;
  salary?: number | string | null;
  salaryUnit?: string | null;
  salaryPeriod?: string | null;
}

/**
 * 报名工单 `currentStatus` 中文全集（海绵领域语言，9 态）。
 *
 * 只用于响应的本地判定，不是 queryParam.currentStatus 的请求枚举。
 * 状态词是海绵的领域语言，唯一权威在此。此前全集只存在于 SignupWorkOrderItem 的行注释里，
 * 而"活跃约面"语义子集在 precheck / oob-work-order / follow-up.processor 不再各自维护字面副本。
 *
 * ⚠️ 该字段由运营手工维护、严重滞后（2026-09-16 裁定）：取消 / 改约不看它，
 * 面向候选人的口径不得引用它；其余消费点只当弱提示、fail-closed 转人工。
 *
 * ⚠️ 各消费点的比较预处理（precheck 的 normalizePolicyText、oob 的 trim）**各自保留**，
 * 本常量只统一集合成员，不统一比较函数——统一比较属于行为变更。
 */
export const SIGNUP_WORK_ORDER_STATUSES = [
  '约面待确认',
  '约面失败',
  '约面取消',
  '约面成功',
  '面试失败',
  '面试成功',
  '上岗失败',
  '上岗成功',
  '已离职',
] as const;

export type SignupWorkOrderStatus = (typeof SIGNUP_WORK_ORDER_STATUSES)[number];

/**
 * 仍处于约面阶段（流程未终结）的工单状态。
 *
 * 其余状态都说明报名已失败/取消，或面试结果、后续结果已产生——复聊不再提醒或追问，
 * precheck 在途工单探测也只认这两态。
 */
export const ACTIVE_INTERVIEW_WORK_ORDER_STATUSES: ReadonlySet<string> = new Set<string>([
  '约面待确认',
  '约面成功',
]);

/** 只读面后跟进视图；不参与在途查重或自助改约。 */
export const POST_INTERVIEW_WORK_ORDER_STATUSES: ReadonlySet<string> =
  new Set<SignupWorkOrderStatus>(['面试成功', '上岗成功']);

/**
 * 仍未出最终结果的工单状态：约面在途两态 + 面试通过待上岗。
 * 清 booked 终态前的复核只认这三态——候选人名下还有任一张，报名关系就还在，不得回退终态。
 */
export const OPEN_RESULT_WORK_ORDER_STATUSES: ReadonlySet<string> = new Set<string>([
  ...ACTIVE_INTERVIEW_WORK_ORDER_STATUSES,
  '面试成功',
]);

/** 候选人维度的工单查询结果。 */
export interface SignupWorkOrdersResult {
  candidateName?: string | null;
  gender?: string | number | null;
  phone?: string | null;
  age?: number | null;
  total: number;
  workOrders: SignupWorkOrderItem[];
}

export const SignupWorkOrderOperationLogSchema = z
  .object({
    operationTime: z.string().nullable().optional(),
    operationType: z.union([z.string(), z.number()]).nullable().optional(),
    operationName: z.string().nullable().optional(),
  })
  .passthrough();

export const SignupWorkOrderItemSchema = z
  .object({
    workOrderId: z.coerce.number().int(),
    candidateName: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    signupSource: z.string().nullable().optional(),
    signupSourceName: z.string().nullable().optional(),
    operationLogs: z.array(SignupWorkOrderOperationLogSchema).nullable().optional(),
    signUpTime: z.string().nullable().optional(),
    interviewTime: z.string().nullable().optional(),
    interviewPassTime: z.string().nullable().optional(),
    brandId: z.number().nullable().optional(),
    brandName: z.string().nullable().optional(),
    companyId: z.number().nullable().optional(),
    companyName: z.string().nullable().optional(),
    projectId: z.number().nullable().optional(),
    projectName: z.string().nullable().optional(),
    jobId: z.number().nullable().optional(),
    jobBasicInfoId: z.number().nullable().optional(),
    jobName: z.string().nullable().optional(),
    currentStatus: z.string().nullable().optional(),
    workOrderStatus: z.union([z.number(), z.string()]).nullable().optional(),
    salary: z.union([z.number(), z.string()]).nullable().optional(),
    salaryUnit: z.string().nullable().optional(),
    salaryPeriod: z.string().nullable().optional(),
  })
  .passthrough();

export const SignupWorkOrdersApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        candidateName: z.string().nullable().optional(),
        gender: z.union([z.string(), z.number()]).nullable().optional(),
        phone: z.string().nullable().optional(),
        age: z.number().nullable().optional(),
        total: z.number().nullable().optional(),
        workOrders: z.array(SignupWorkOrderItemSchema).nullable().optional(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();

/** self/list/v2 分页结果：行仍是工单，但顶层不再有候选人信息（每行自带 phone/candidateName/signupSource）。 */
export interface SelfSignupWorkOrdersV2Result {
  /** 海绵下发的总数；接口没给时原样为 null（不回落成本页行数），翻页判停由调用方自行处理。 */
  total: number | null;
  workOrders: SignupWorkOrderItem[];
}

export const SelfSignupWorkOrdersV2ApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .object({
        total: z.number().nullable().optional(),
        result: z.array(SignupWorkOrderItemSchema).nullable().optional(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();

// ==================== 海绵工单变更 cancel / interviewTime/modify ====================

/** 取消工单参数（POST ${SPONGE_API_BASE_URL}/ai/api/workorder/cancel）。 */
export interface CancelWorkOrderParams {
  /** 工单 ID */
  workOrderId: number;
  /** 取消原因 ID（来自失败原因字典）。 */
  cancelReasonId: number;
  /** 取消原因具体描述（候选人原话，可选）。 */
  cancelReasonDesc?: string;
}

/** 修改约面时间参数（POST ${SPONGE_API_BASE_URL}/ai/api/workorder/interviewTime/modify）。 */
export interface ModifyInterviewTimeParams {
  /** 工单 ID */
  workOrderId: number;
  /** 新约面时间，格式 yyyy-MM-dd HH:mm。 */
  newInterviewTime: string;
}

/** 工单变更类接口的统一返回（cancel / interviewTime/modify 同形：code/message/data）。 */
export interface WorkOrderMutationResult {
  success: boolean;
  code: number;
  message?: string;
}

/** cancel / interviewTime/modify 响应结构（data 为字符串，不承载业务数据）。 */
export const WorkOrderMutationApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z.string().nullable().optional(),
  })
  .passthrough();

// ==================== 海绵失败原因字典 failureReasons/byPids ====================

/** 单个失败原因（字典叶子项）。 */
export interface FailureReasonItem {
  /** 失败原因 ID（取消工单时作为 cancelReasonId）。 */
  id: number;
  /** 失败原因描述。 */
  info: string;
}

export const FailureReasonsByPidsApiResponseSchema = z
  .object({
    code: z.number(),
    message: z.string().optional(),
    data: z
      .array(
        z
          .object({
            pid: z.number(),
            info: z.string().nullable().optional(),
            failureReasonsDTOList: z
              .array(
                z
                  .object({
                    id: z.coerce.number().int(),
                    info: z.string().nullable().optional(),
                  })
                  .passthrough(),
              )
              .nullable()
              .optional(),
          })
          .passthrough(),
      )
      .nullable()
      .optional(),
  })
  .passthrough();
