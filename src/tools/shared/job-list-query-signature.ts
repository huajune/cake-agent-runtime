/**
 * duliday_job_list 查询签名：把一次岗位查询的「实质过滤条件」归一成稳定字符串，
 * 用于跨轮比对"两轮查询是否有实质差异"。
 *
 * 签名相同只说明条件相同；实时岗位可能变化。模型曾在承诺"扩大范围再查"后连续三轮发出完全相同的入参、
 * 逐字复读"没有"；此时必须实质调整查询，或按"两轮推荐不满意后征询入群"的兜底阶梯推进，
 * 不得复读。
 *
 * 签名只包含影响结果集的过滤维度；include* 渲染开关、responseFormat 不参与。
 * 数组排序去重后参与，坐标四舍五入到 3 位小数（~110m），避免无意义抖动。
 */

import { canonicalizeScheduleConstraint } from '@resolution/schedule/equivalence';
import { normalizeBrandNameForComparison } from '@resolution/brand/brand-normalize';
import { asArray, asRecord } from '@infra/utils/object.util';

interface SignatureLocation {
  longitude?: number | null;
  latitude?: number | null;
  range?: number | null;
}

export interface JobListQuerySignatureInput {
  purpose?: 'recommend' | 'inspect';
  preferFlexibleSchedule?: boolean;
  cityNameList: string[];
  regionNameList: string[];
  brandAliasList: string[];
  brandIdList: number[];
  /** 品牌过滤方向；同一品牌的 enforce / exclude 会产生不同结果集。 */
  brandFilterMode?: 'enforce' | 'exclude' | null;
  /**
   * exclude 模式本地剔除的品牌标准名。排除品牌不进上游查询参数
   * （brandAliasList/brandIdList 在 exclude 时为空），必须单独参与签名，
   * 否则"排除肯德基"与"不限品牌"、或换一个排除对象都会被误判为同一查询。
   */
  excludeBrandNames?: string[];
  projectNameList: string[];
  projectIdList: number[];
  storeNameList: string[];
  searchJobName?: string | null;
  jobCategoryList: string[];
  jobIdList: number[];
  salaryPeriodNameList: string[];
  location?: SignatureLocation | null;
  /** 结构化班次约束（本地过滤生效维度），任意可序列化对象。 */
  candidateScheduleConstraint?: Record<string, unknown> | null;
  /** 候选人用工形式意向（本地过滤生效维度）。 */
  candidateLaborForm?: string | null;
  /** 包住模式（解除距离锚 + 住宿福利筛）：与同城普通查询结果集不同，必须入签名。 */
  requireAccommodation?: boolean | null;
}

function normalizeStrings(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort();
}

function normalizeNumbers(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function roundCoord(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value * 1000) / 1000;
}

/** 计算查询签名；入参相同（实质过滤条件层面）必得相同签名。 */
export function buildJobListQuerySignature(input: JobListQuerySignatureInput): string {
  const normalizedLocation = input.location
    ? {
        lng: roundCoord(input.location.longitude),
        lat: roundCoord(input.location.latitude),
        range: input.location.range ?? null,
      }
    : null;
  const hasLocationFilter = normalizedLocation
    ? Object.values(normalizedLocation).some((value) => value !== null)
    : false;
  const payload = {
    purpose: input.purpose ?? 'recommend',
    preferFlexibleSchedule: input.preferFlexibleSchedule ?? false,
    city: normalizeStrings(input.cityNameList),
    region: normalizeStrings(input.regionNameList),
    brandAlias: normalizeStrings(input.brandAliasList),
    brandId: normalizeNumbers(input.brandIdList),
    brandMode: input.brandFilterMode ?? null,
    excludeBrand: normalizeStrings(input.excludeBrandNames ?? []),
    project: normalizeStrings(input.projectNameList),
    projectId: normalizeNumbers(input.projectIdList),
    store: normalizeStrings(input.storeNameList),
    searchJobName: input.searchJobName?.trim() || null,
    category: normalizeStrings(input.jobCategoryList),
    jobId: normalizeNumbers(input.jobIdList),
    // 只在包住模式下入签名，普通查询的签名字符串与存量落库值保持逐字一致
    ...(input.requireAccommodation === true ? { requireAccommodation: true } : {}),
    settlement: normalizeStrings(input.salaryPeriodNameList),
    location: hasLocationFilter ? normalizedLocation : null,
    schedule: canonicalizeScheduleConstraint(input.candidateScheduleConstraint),
    laborForm: input.candidateLaborForm?.trim() || null,
  };
  return JSON.stringify(payload);
}

/** 按写入端的字段读出可复述的正向条件。数字品牌 ID 只由本轮已加载的目录还原。 */
export function extractPositiveQueryTerms(
  signature: string,
  lookupBrandName?: (brandId: number) => string | undefined,
  areaName?: string | null,
): string[] {
  let query: Record<string, unknown> | null;
  try {
    query = asRecord(JSON.parse(signature));
  } catch {
    return [];
  }
  if (!query) return [];

  const terms = [
    ...asArray(query.city),
    ...asArray(query.region),
    ...asArray(query.project),
    ...asArray(query.store),
    query.searchJobName,
  ];
  const location = asRecord(query.location);
  if (areaName && Number.isFinite(location?.lng) && Number.isFinite(location?.lat))
    terms.push(areaName);
  if (query.brandMode == null || query.brandMode === 'enforce') {
    terms.push(...asArray(query.brandAlias));
    for (const id of asArray(query.brandId)) {
      if (typeof id === 'number') terms.push(lookupBrandName?.(id));
    }
  }
  const excluded = new Set(
    asArray(query.excludeBrand)
      .filter((name): name is string => typeof name === 'string')
      .map(normalizeBrandNameForComparison),
  );
  return normalizeStrings(
    terms.filter(
      (term): term is string =>
        typeof term === 'string' && !excluded.has(normalizeBrandNameForComparison(term)),
    ),
  );
}

/**
 * 重复查询提醒：与上一轮签名一致时注入工具结果头部，在模型的决策时刻堵死复读，
 * 并把出口指回既有兜底阶梯（改查询 → 两轮推荐均不满意时征询入群）。
 */
export const REPEAT_QUERY_NOTICE =
  '⚠️ **重复查询提醒**：本次查询条件与上一轮完全一致，岗位结果以本次实时返回为准。' +
  '若上一轮结果已经无法满足候选人明确提出的需求，' +
  '本轮**禁止**基于相同结果复读上一轮话术、也禁止再次原样反问同一个问题，按下面顺序推进：\n' +
  '1. 还能实质调整查询条件的（如去掉 regionNameList 扩大到全市、放宽品牌/品类、调整距离范围），仅在候选人授权范围内调整后重新查询，不得放宽班次硬条件；\n' +
  '2. 调整后仍为 0 条的真实无岗，只如实说明一次"暂时没有满足该条件的岗位"并结束本轮，不调用 invite_to_group；\n' +
  '3. 候选人已连续两轮否定具体推荐时，停止第三轮查询，只征询是否愿意入群；本轮不实调，下一轮明确同意后才调用 invite_to_group；\n' +
  '4. 本会话已经成功拉群时，禁止继续查询、推荐或询问其他区域，只提示留意既有群消息。\n' +
  '另外：若你已向候选人承诺扩大范围或重新查询，本轮必须实质调整查询条件；严禁声称已扩大范围却原样重查。';
