import { z } from 'zod';
import { WELFARE_KINDS } from '@shared-types/welfare.types';
import type { JobSchedule, TimeRange } from '@resolution/schedule/types';

/** 候选岗位池摘要中的福利档位。 */
export const RecommendedJobWelfareKindSchema = z.enum(WELFARE_KINDS);

export type RecommendedJobWelfareKind = z.infer<typeof RecommendedJobWelfareKindSchema>;

/**
 * 精简岗位记忆中的福利事实。
 *
 * 不保存保险：保险/社保属于敏感口径，避免它进入每轮 prompt 后被模型主动包装成普通福利。
 * meals/accommodation 保留明确的“无/未明确”，用于阻止模型在后续追问中把缺失事实脑补成有。
 */
export interface RecommendedJobWelfareFacts {
  meals: RecommendedJobWelfareKind;
  accommodation: RecommendedJobWelfareKind;
  hasTrafficAllowance: boolean;
  hasPromotionWelfare: boolean;
  otherWelfareItems: string[];
}

export const RecommendedJobWelfareFactsSchema = z.object({
  meals: RecommendedJobWelfareKindSchema,
  accommodation: RecommendedJobWelfareKindSchema,
  hasTrafficAllowance: z.boolean(),
  hasPromotionWelfare: z.boolean(),
  otherWelfareItems: z.array(z.string()),
});

/**
 * 岗位对候选人社会身份的要求档位。取值由海绵 `hiringRequirement.figure` 封闭选项
 * （学生 / 社会人士 / 第二职业 / 不限）派生，与收资表「社会身份」三选项同源；
 * 查岗侧学生硬过滤、岗位卡「学生身份要求」行与会话岗位记忆读的是同一个值。
 *
 * - `social_only` / `second_job_only`：不接受在校学生（平台把「第二职业」与「全日制在校学生」列为互斥选项）；
 * - `any` / `student_only`：接受在校学生；
 * - `unspecified`：岗位社会身份字段为空。该字段在岗位后台必填，为空属数据缺失，不等于不限身份。
 */
export const JOB_STUDENT_TIERS = [
  'student_only',
  'social_only',
  'second_job_only',
  'any',
  'unspecified',
] as const;

export const JobStudentTierSchema = z.enum(JOB_STUDENT_TIERS);

export type JobStudentTier = z.infer<typeof JobStudentTierSchema>;

export type FlexibleShiftWindowSummary = TimeRange &
  Pick<Extract<JobSchedule, { arrangementType: '灵活排班' }>, 'minimumMinutes'>;

/** 候选岗位池摘要 — 复用 jobId 和补充查询。 */
export interface RecommendedJobSummary {
  jobId: number;
  brandName: string | null;
  jobName: string | null;
  storeName: string | null;
  storeAddress?: string | null;
  cityName: string | null;
  regionName: string | null;
  laborForm: string | null;
  /** 兼职类型（laborForm=兼职 时的细分：寒假工/暑假工/小时工）。可选：历史存量记录无此字段。 */
  partTimeJobType?: string | null;
  salaryDesc: string | null;
  /**
   * 结算摘要（正式/培训等多方案分别保留）。可选：历史存量记录无此字段。
   * 不能用综合薪资的“元/月”替代结算周期。
   */
  settlementSummary?: string | null;
  /** 供展示的班次摘要。null 表示工具调用时未获取到班次数据。 */
  shiftSummary?: string | null;
  /** 灵活排班的区间与每班时长；旧岗位摘要可能仅有展示文案。 */
  flexibleShiftWindow?: FlexibleShiftWindowSummary | null;
  /** 最近一次预检取得的面试时段，仅为时刻作证。可约日期仍以实时预检为准。 */
  interviewTimeRanges?: string[];
  jobCategoryName: string | null;
  ageRequirement?: string | null;
  educationRequirement?: string | null;
  healthCertificateRequirement?: string | null;
  /** 学生身份要求的展示文案（与岗位卡「学生身份要求」行同一函数生成）。历史存量记录可能是自由文本推断值。 */
  studentRequirement?: string | null;
  /**
   * 结构化社会身份档位，学生能否安排以它为准。可选：2026-10-14 之前写入的存量记录无此字段，
   * 消费方须把缺失视为“未记录”，不得回落到 studentRequirement 文本推断。
   */
  studentTier?: JobStudentTier | null;
  /** 岗位筛选条件是否明确要求简历。可选：历史存量记录无此字段。 */
  resumeRequired?: boolean;
  distanceKm?: number | null;
  /** 工具查询时已获取的福利事实。可选：历史存量记录或未请求福利时无此字段。 */
  welfareFacts?: RecommendedJobWelfareFacts | null;
}

export const RecommendedJobSummarySchema = z.object({
  jobId: z.number().int(),
  brandName: z.string().nullable(),
  jobName: z.string().nullable(),
  storeName: z.string().nullable(),
  storeAddress: z.string().nullable().optional(),
  cityName: z.string().nullable(),
  regionName: z.string().nullable(),
  laborForm: z.string().nullable(),
  partTimeJobType: z.string().nullable().optional(),
  salaryDesc: z.string().nullable(),
  settlementSummary: z.string().nullable().optional(),
  shiftSummary: z.string().nullable().optional(),
  flexibleShiftWindow: z
    .object({
      startMinute: z.number().int(),
      endMinute: z.number().int(),
      minimumMinutes: z.number().int(),
    })
    .nullish(),
  interviewTimeRanges: z.array(z.string()).optional(),
  jobCategoryName: z.string().nullable(),
  ageRequirement: z.string().nullable().optional(),
  educationRequirement: z.string().nullable().optional(),
  healthCertificateRequirement: z.string().nullable().optional(),
  studentRequirement: z.string().nullable().optional(),
  studentTier: JobStudentTierSchema.nullable().optional(),
  resumeRequired: z.boolean().optional(),
  distanceKm: z.number().nullable().optional(),
  welfareFacts: RecommendedJobWelfareFactsSchema.nullable().optional(),
});
