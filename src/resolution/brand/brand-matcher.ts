/**
 * 品牌匹配主体 + 解析管线（迁移自旧规则轨的
 * detectBrandAliasHints 匹配主体，新增置信度档位 / 极性 / 歧义 / 品牌ID 契约解析）。
 *
 * 核心导出为纯函数 resolveBrands(text, source, catalog)：单测直接注入目录，
 * 不需要 NestJS 容器；BrandResolutionService 只是薄封装（§3.4）。
 *
 * 匹配规则（§4.2/§4.3）：
 * - 品牌 ID（"品牌ID：10239" 格式契约）> 标准名精确 > 唯一别名精确 > 安全长别名包含
 * - 短中文别名只做全等 token 匹配；短英数别名（2-3 字符）允许 token 边界包含（"kfc松江"）
 * - 冲突别名标记歧义（ambiguous），不直接选择其中一个
 * - 品牌库对不上的词一律不当成品牌（查不到就不猜）
 */

import type { BrandItem } from '@/sponge/sponge.types';
import { stripLocationShareMarkup, stripTimeContext } from '@resolution/signal/markers';
import { maskSelfIntroductionValue } from '@resolution/signal/self-introduction';
import { readBrandIdMentions } from '@resolution/signal/brand-id';
import {
  isResumeImageDescription,
  visualJobNames,
  type FinalizedVisualFactSheet,
} from '@resolution/signal/visual';
import { listUniqueDistrictCityEntries } from '@resolution/geo';
import {
  BRAND_CONFIDENCE,
  truncateSourceText,
  type BrandCandidate,
  type BrandMatchType,
  type BrandResolution,
  type BrandResolutionSource,
} from './brand-resolution.types';
import {
  buildExactMatchTokens,
  normalizeBrandNameForComparison,
  normalizeForBrandMatch,
} from './brand-normalize';
import {
  buildBrandCatalogIndex,
  distinctBrandsOf,
  type BrandCatalogCandidate,
  type BrandCatalogIndex,
} from './catalog-index';
import { matchCategories } from './category-expansion';
import {
  detectGlobalBrandControls,
  isBrandSpanHistoryContext,
  isBrandSpanNegated,
  splitClauses,
  stripPolarityControlWords,
} from './polarity-rules';

/** 提及集合不选择意向：负向/履历照收，歧义词形的所有目录候选均有出处。 */
export function brandMentionKeys(resolutions: readonly BrandResolution[]): string[] {
  return resolutions.flatMap((resolution) =>
    [resolution.canonicalName, ...(resolution.candidates ?? []).map((brand) => brand.canonicalName)]
      .map(normalizeBrandNameForComparison)
      .filter(Boolean),
  );
}

export function resolveBrandMentionKeys(
  text: string,
  source: BrandResolutionSource,
  catalog: readonly BrandItem[],
  contactName?: string,
): string[] {
  if (source === 'contact_name') return brandMentionKeys(resolveBrands(text, source, catalog));
  return catalogBrandMentionKeys(
    source === 'user_text' ? candidateBrandText(text, contactName) : text,
    source,
    catalog,
  );
}

/** 只比对目录词形，允许调用方核验被遮蔽的昵称内容；不产生任何意向事实。 */
export function catalogBrandMentionKeys(
  text: string,
  source: BrandResolutionSource,
  catalog: readonly BrandItem[],
): string[] {
  const normalized = normalizeForBrandMatch(text);
  if (!normalized || catalog.length === 0) return [];
  // ID 继续复用既有契约；词形提及不消费意向解析器的否定/地理/短名过滤。
  const keys = new Set(
    brandMentionKeys(
      resolveBrands(text, source, catalog).filter((item) => item.matchType === 'brand_id'),
    ),
  );
  const index = buildBrandCatalogIndex(catalog);
  for (const candidate of index.candidates) {
    if (normalized.includes(candidate.normalized)) {
      keys.add(normalizeBrandNameForComparison(candidate.brandName));
    }
  }
  // 品类提及独立展开，不因同段已出现某个具体品牌而跳过，也不裁定意向极性。
  for (const category of index.categories) {
    if (category.keywords.some((keyword) => normalized.includes(keyword))) {
      for (const brand of category.brands) keys.add(normalizeBrandNameForComparison(brand));
    }
  }
  return [...keys];
}

/** 匹配方式的优先级（越小越优先，§4.2）。 */
const MATCH_TYPE_PRIORITY: Record<BrandMatchType, number> = {
  brand_id: 0,
  canonical_exact: 1,
  alias_exact: 2,
  alias_containment: 3,
  category_expansion: 4,
};

const CONFIDENCE_BY_MATCH_TYPE: Record<BrandMatchType, number> = {
  brand_id: BRAND_CONFIDENCE.brandId,
  canonical_exact: BRAND_CONFIDENCE.canonicalExact,
  alias_exact: BRAND_CONFIDENCE.aliasExact,
  alias_containment: BRAND_CONFIDENCE.aliasContainment,
  category_expansion: BRAND_CONFIDENCE.categoryExpansion,
};

const DISTRICT_SUFFIXES_BY_CITY = listUniqueDistrictCityEntries().reduce(
  (index, [district, city]) => {
    const normalizedCity = normalizeForBrandMatch(city);
    const normalizedDistrict = normalizeForBrandMatch(district);
    const districts = index.get(normalizedCity) ?? [];
    districts.push(normalizedDistrict);
    index.set(normalizedCity, districts);
    return index;
  },
  new Map<string, string[]>(),
);

interface ClauseMatch {
  entries: BrandCatalogCandidate[];
  matchType: Extract<BrandMatchType, 'canonical_exact' | 'alias_exact' | 'alias_containment'>;
  matchedText: string;
  /** 命中所在子句的用户原文（归因用，见 BrandResolution.sourceText）。 */
  sourceText: string;
  negated: boolean;
  /** 处于履历/过往就职语境（见 BrandResolution.historyContext）。 */
  historyContext: boolean;
}

/** 只遮名字槽。自介后的独立求职语句仍由同一个目录匹配入口处理。 */
export function candidateBrandText(text: string, contactName?: string): string {
  const content = stripTimeContext(text).trim();
  if (contactName && normalizeForBrandMatch(content) === normalizeForBrandMatch(contactName))
    return '';
  return maskSelfIntroductionValue(content, (value) => SELF_INTRO_JOB_HINT_PATTERN.test(value));
}

/**
 * `[位置分享]` 结构化消息段：场所名/地址是候选人所在位置的地理数据，不是求职意向品牌。
 *
 * 生产实例 ：候选人分享自身定位「[位置分享] 沃尔玛(上海田林店)
 * （徐汇区田林路103-4号） [经纬度:…]」，"沃尔玛"命中品牌库后把已确立的主品牌
 * 成都你六姐顶下台。段内文本一律不参与品牌解析；地理语义由 geo 域承接。
 */
function stripLocationShareSegments(text: string): string {
  return stripLocationShareMarkup(text, ' ');
}

/** 回合内和异步补写均依同一张图判来源，简历只贡献履历信号。 */
export function resolveVisualBrands(
  sheet: FinalizedVisualFactSheet,
  catalog: readonly BrandItem[],
): BrandResolution[] {
  const names =
    !sheet.degraded && sheet.kind === 'job_posting'
      ? visualJobNames(sheet, false)
      : [sheet.rawDescription];
  const signals = names.flatMap((name) => resolveBrands(name, 'image_description', catalog));
  return sheet.kind === 'resume' || isResumeImageDescription(sheet.rawDescription)
    ? signals.map((signal) => ({ ...signal, historyContext: true }))
    : signals;
}

/**
 * 解析一段文本中的品牌信号（无状态纯函数）。
 *
 * 返回带来源标签的候选品牌信号列表；跨来源合并与状态写入由调用方负责（§2）。
 */
export function resolveBrands(
  text: string | null | undefined,
  source: BrandResolutionSource,
  catalog: ReadonlyArray<BrandItem>,
  contactName?: string,
): BrandResolution[] {
  const trimmed = text?.trim();
  if (!trimmed || catalog.length === 0) return [];

  // 位置分享段先整体剥除再解析（含品类展开轨——场所名里的品类词同样不是意向）。
  // 运营备注常用分隔符或「KFC松江」这样的缩写+地名。纯中文昵称独立出现没有意向证据。
  const index = buildBrandCatalogIndex(catalog);
  if (source === 'contact_name' && /^[\p{Script=Han}]+$/u.test(trimmed)) {
    const exact = index.byNormalized.get(normalizeForBrandMatch(trimmed)) ?? [];
    if (!exact.some((entry) => entry.isCanonical)) return [];
  }
  const content = stripLocationShareSegments(
    source === 'user_text' ? candidateBrandText(trimmed, contactName) : trimmed,
  );
  if (!content.trim()) return [];

  const results: BrandResolution[] = [];

  // 1. 品牌 ID 契约行（图片描述为主，任何来源出现均认）。
  const idResolutions = resolveBrandIdMentions(content, source, index);
  results.push(...idResolutions);

  // 2. 全局品牌控制（browse_all / 品牌为空的 negative）。昵称不是意图表达，跳过。
  if (source !== 'contact_name') {
    for (const control of detectGlobalBrandControls(content)) {
      results.push({
        canonicalName: null,
        brandId: null,
        matchedText: control.matchedText,
        sourceText: truncateSourceText(content),
        source,
        matchType: null,
        intentPolarity: control.polarity,
        confidence: BRAND_CONFIDENCE.canonicalExact,
        ambiguous: false,
      });
    }
  }

  // 3. 逐子句实体匹配 + 子句内极性判定。
  const clauseMatches = splitClauses(content).flatMap((clause) =>
    matchClause(clause, source, index),
  );

  // 歧义词形：同一词形对应多个品牌 → 单独产出 ambiguous 结果，不参与品牌去重。
  const uniqueMatches: Array<ClauseMatch & { brand: BrandCandidate }> = [];
  for (const match of clauseMatches) {
    const brands = distinctBrandsOf(match.entries);
    if (brands.length > 1) {
      results.push({
        canonicalName: null,
        brandId: null,
        matchedText: match.matchedText,
        sourceText: truncateSourceText(match.sourceText),
        source,
        matchType: match.matchType,
        intentPolarity: match.negated ? 'negative' : 'positive',
        confidence: BRAND_CONFIDENCE.ambiguous,
        ambiguous: true,
        candidates: brands.map((brand) => ({
          canonicalName: brand.brandName,
          brandId: brand.brandId,
        })),
      });
      continue;
    }
    uniqueMatches.push({
      ...match,
      brand: { canonicalName: brands[0].brandName, brandId: brands[0].brandId },
    });
  }

  // 品牌去重：同一品牌命中标准名与别名时只返回一个结果（取最高档位）；
  // 同一品牌同轮又要又不要时，显式否定优先（§5.2 规则 3）。
  const byBrand = new Map<string, { brand: BrandCandidate; match: ClauseMatch }>();
  for (const match of uniqueMatches) {
    const key = match.brand.canonicalName;
    const existing = byBrand.get(key);
    if (!existing) {
      byBrand.set(key, { brand: match.brand, match });
      continue;
    }
    const better =
      MATCH_TYPE_PRIORITY[match.matchType] < MATCH_TYPE_PRIORITY[existing.match.matchType];
    byBrand.set(key, {
      brand: match.brand,
      match: {
        ...(better ? match : existing.match),
        negated: existing.match.negated || match.negated,
        // 履历标记同否定一样 OR 合并：任一子句给出确定性履历证据即携带。
        // 同轮"履历提及 + 显式新意向"指向同一品牌的极端形态会被保守合并成履历——
        // 影响仅限本轮不顶替在位品牌，下一轮单独提及即恢复（替换式状态机自愈）。
        historyContext: existing.match.historyContext || match.historyContext,
      },
    });
  }

  const idMatchedBrands = new Set(
    idResolutions.map((r) => r.canonicalName).filter((name): name is string => Boolean(name)),
  );
  for (const { brand, match } of byBrand.values()) {
    if (idMatchedBrands.has(brand.canonicalName)) continue; // brand_id 档已覆盖（§4.2 只返回一条）
    results.push({
      canonicalName: brand.canonicalName,
      brandId: brand.brandId,
      matchedText: match.matchedText,
      sourceText: truncateSourceText(match.sourceText),
      source,
      matchType: match.matchType,
      intentPolarity: match.negated ? 'negative' : 'positive',
      confidence: CONFIDENCE_BY_MATCH_TYPE[match.matchType],
      // 只在有确定性履历证据时携带（true|缺省语义，见类型注释）。
      ...(match.historyContext && !match.negated ? { historyContext: true as const } : {}),
      ambiguous: false,
    });
  }

  // 4. 品类展开：命中品类词且未命中任何具体品牌时触发；昵称不做品类展开（§3.2）。
  const matchedSpecificBrand =
    idResolutions.length > 0 || uniqueMatches.length > 0 || results.some((r) => r.ambiguous);
  if (!matchedSpecificBrand && source !== 'contact_name') {
    const normalizedText = normalizeForBrandMatch(content);
    for (const { category, matchedKeyword, matchedIndex } of matchCategories(
      normalizedText,
      index.categories,
    )) {
      // 品类词处于否定语境（"不要咖啡"）时不展开：确定性轨宁缺毋滥，交 LLM 轨处理。
      // 位置取自 matchCategories 命中的那次出现——不能重新 indexOf，否则"咖啡师…不要咖啡"
      // 这类文本会把否定判定锚到工种词那次出现上。
      if (isBrandSpanNegated(normalizedText, matchedIndex, matchedKeyword.length)) {
        continue;
      }
      // 品类命中一律展开为全部成员品牌（§3.2）——不设默认品牌，理由见
      // category-expansion.ts 的 BRAND_CATEGORIES 注释。
      for (const brandName of category.brands) {
        results.push({
          canonicalName: brandName,
          brandId: index.brandIdByName.get(brandName) ?? null,
          matchedText: category.label,
          sourceText: truncateSourceText(content),
          source,
          matchType: 'category_expansion',
          intentPolarity: 'positive',
          confidence: BRAND_CONFIDENCE.categoryExpansion,
          ambiguous: false,
        });
      }
    }
  }

  return results;
}

/** 解析 "品牌ID：10239" 契约行；ID 必须在品牌库命中，查不到就不猜。 */
function resolveBrandIdMentions(
  text: string,
  source: BrandResolutionSource,
  index: BrandCatalogIndex,
): BrandResolution[] {
  const results: BrandResolution[] = [];
  const seen = new Set<number>();
  for (const match of readBrandIdMentions(text)) {
    const brandId = match.id;
    if (!Number.isFinite(brandId) || seen.has(brandId)) continue;
    seen.add(brandId);
    if (index.nonEmployerBrandIds.has(brandId)) continue;
    const brand = index.byBrandId.get(brandId);
    if (!brand) continue;
    results.push({
      canonicalName: brand.name,
      brandId,
      matchedText: match.text,
      sourceText: truncateSourceText(text),
      source,
      matchType: 'brand_id',
      intentPolarity: 'positive',
      confidence: BRAND_CONFIDENCE.brandId,
      ambiguous: false,
    });
  }
  return results;
}

const SHORT_LATIN_NICKNAME_PATTERN = /^(?:你好|嗨)?(?:我是|我叫|叫我|昵称是)[a-z0-9]{2,3}$/;
const GEOGRAPHIC_SUFFIX_PATTERN =
  /^(?:大道|街道|地铁站|公交站|小区|开发区|路|街|巷|弄|胡同|镇|乡|村|区|县|市|苑|园|里|号)/;

/**
 * 裸自我介绍是加好友昵称验证语，不写品牌；2-3 位昵称还额外拦截 contact_name。
 * 带求职/地点上下文的 "ZARA导购"、"KFC松江" 仍按原规则识别。
 */
function isLowInformationShortLatinMatch(params: {
  normalizedClause: string;
  normalizedAlias: string;
  source: BrandResolutionSource;
  /** 该别名所属品牌标准名的归一化形态（昵称轨短中文别名豁免判据）。 */
  canonicalNormalized?: string;
  exactContactLabel: boolean;
}): boolean {
  if (params.source === 'contact_name') {
    if (params.exactContactLabel) return false;
    // 昵称轨的 1-2 字中文别名（阳光/星星/美好）几乎全是日常词，命中即把候选人昵称当品牌
    // （badcase fhae8r60：昵称「阳光」→ Sunflour阳光粮品，候选人答"浦东张江"被回"阳光粮品附近无岗"）。
    // 两字前缀不能代表运营已标注的品牌；候选人点名仍使用目录的显式别名。
    if (
      /^[\u4e00-\u9fff]{1,2}$/u.test(params.normalizedAlias) &&
      params.canonicalNormalized !== params.normalizedAlias
    ) {
      return true;
    }
    return (
      params.normalizedAlias.length >= 1 &&
      params.normalizedAlias.length <= 3 &&
      [...params.normalizedAlias].every((character) => {
        const code = character.charCodeAt(0);
        return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
      }) &&
      params.normalizedClause === params.normalizedAlias
    );
  }
  if (params.source !== 'user_text') return false;
  if (isBareSelfIntroduction(params.normalizedClause, params.normalizedAlias)) return true;
  if (isLatinNicknameSelfIntroMatch(params.normalizedClause, params.normalizedAlias)) return true;
  if (!/^[a-z0-9]{2,3}$/.test(params.normalizedAlias)) return false;
  if (isGroupNicknameIntroduction(params.normalizedClause, params.normalizedAlias)) return true;
  return SHORT_LATIN_NICKNAME_PATTERN.test(params.normalizedClause);
}

const SELF_INTRO_PREFIX_PATTERN = /^(?:你好|哈喽|嗨)?(?:我是|我叫|叫我|昵称是)/;
/** 自介余部出现任一求职语境信号即不算昵称（"我是想问luckin还招吗"照常识别）。 */
const SELF_INTRO_JOB_HINT_PATTERN = /[想找要问招做干]|应聘|兼职|全职|工作|上班|岗位?/;

/**
 * 自介句里的英数昵称片段不是品牌。「我是🥚冠Bing」归一化剥掉 emoji 后是
 * "我是冠bing"，而 ≥4 字符英数别名（如 BIIIING缤水 的 "bing"）允许无边界子串包含，
 * 昵称自介必误命中。既有 2-3 字符守卫覆盖不到这一档：
 * 自介前缀 + 余部呈昵称形态（短、含命中别名、无求职语境词）→ 判低信息放弃匹配。
 */
function isLatinNicknameSelfIntroMatch(normalizedClause: string, normalizedAlias: string): boolean {
  if (!/^[a-z0-9]{2,8}$/.test(normalizedAlias)) return false;
  const prefix = SELF_INTRO_PREFIX_PATTERN.exec(normalizedClause);
  if (!prefix) return false;
  const remainder = normalizedClause.slice(prefix[0].length);
  if (remainder.length === 0 || remainder.length > 12) return false;
  if (!remainder.includes(normalizedAlias)) return false;
  return !SELF_INTRO_JOB_HINT_PATTERN.test(remainder);
}

function isBareSelfIntroduction(normalizedClause: string, normalizedAlias: string): boolean {
  return [
    `我是${normalizedAlias}`,
    `我叫${normalizedAlias}`,
    `叫我${normalizedAlias}`,
    `昵称是${normalizedAlias}`,
    `im${normalizedAlias}`,
    `iam${normalizedAlias}`,
  ].includes(normalizedClause);
}

/**
 * 加群后的来源说明里，末尾 2-3 位英数串通常是群昵称，不是品牌：
 * “我是群聊「独立客&上海餐饮兼职12群」的LL”。
 */
function isGroupNicknameIntroduction(normalizedClause: string, normalizedAlias: string): boolean {
  return (
    /^(?:你好|嗨)?(?:我是|我叫)/.test(normalizedClause) &&
    /(?:群聊|群里|群内|兼职群)/.test(normalizedClause) &&
    normalizedClause.endsWith(normalizedAlias)
  );
}

// 刻意不含"周五"这类星期词：星期+数字（"周五711有班吗"）多是品牌问询而非时段。
const TEMPORAL_PREFIX_PATTERN = /(?:晚上|晚间|夜里|上午|下午|早上|凌晨|中午|傍晚|每天|每晚)$/;
const TEMPORAL_SUFFIX_PATTERN = /^(?:点半|点钟|点|小时|号|月|日|年)/;

/**
 * 时间语境中的数字片段不是品牌："晚上7-11点" 归一化塌缩成 "晚上711点" 后，
 * "711" 会经数字边界包含误命中 7-11便利店。
 * 纯数字别名的命中片段紧邻时段前缀或时间单位后缀时不认；
 * 候选人真指门店的 "去711买东西" / 整句 "7-11" 不受影响。
 */
function isTemporalNumericMatch(
  normalizedClause: string,
  spanStart: number,
  normalizedAlias: string,
): boolean {
  if (spanStart < 0 || !/^[0-9]+$/.test(normalizedAlias)) return false;
  const before = normalizedClause.slice(0, spanStart);
  const after = normalizedClause.slice(spanStart + normalizedAlias.length);
  return TEMPORAL_PREFIX_PATTERN.test(before) || TEMPORAL_SUFFIX_PATTERN.test(after);
}

/** 地址中的同名片段不是品牌："鄂尔多斯路" 不得命中品牌 "鄂尔多斯1980"。 */
function isGeographicNameMatch(
  normalizedClause: string,
  spanStart: number,
  spanLength: number,
): boolean {
  if (spanStart < 0) return false;
  const suffix = normalizedClause.slice(spanStart + spanLength);
  return GEOGRAPHIC_SUFFIX_PATTERN.test(suffix);
}

/**
 * 与全国城市同名的品牌别名（"鄂尔多斯" 之于 "鄂尔多斯1980"），命中片段后紧跟该城市
 * 的已知区县时是"市+区/县"地名短语（"鄂尔多斯东胜" = 鄂尔多斯市东胜区），候选人在
 * 报所在地而非求职意向品牌——别名的无边界子串包含会把它塌缩成品牌，顶掉上一轮真实品牌。
 *
 * 上一函数 isGeographicNameMatch 只认「品牌名 + 通用地理后缀（路/街/区/市…）」，
 * 覆盖不到「鄂尔多斯 + 专有区名(东胜)」这类无通名后缀的市区拼接，故补此判据。
 *
 * 判据刻意留窄：只拦"城市同名别名 + 同城已知区县"这一形态，不把任意汉字延续
 * 都当地名，避免误伤「鄂尔多斯还招人吗」等真实求职表达。
 */
function isCityHomographGeographicMatch(
  cityHomograph: boolean,
  normalizedAlias: string,
  normalizedClause: string,
  spanStart: number,
  spanLength: number,
): boolean {
  if (!cityHomograph || spanStart < 0) return false;
  const suffix = normalizedClause.slice(spanStart + spanLength);
  return (DISTRICT_SUFFIXES_BY_CITY.get(normalizedAlias) ?? []).some((district) =>
    suffix.startsWith(district),
  );
}

/**
 * 岗位卡片「发布方」字段值不是候选人的求职意向品牌。
 *
 * 候选人转发的招聘平台截图里，`发布方：XX·人事招聘主管` 是发布 / 代理主体，与他想去的
 * 雇主品牌是两个不同字段。该字段值命中品牌库即写状态时，会把候选人上一轮真实说过的
 * 品牌顶掉，岗位召回随即跑偏。
 *
 * 处置：标签之后到子句结尾整段不参与匹配。归因用的 sourceText 仍是原子句，
 * 观测侧看得到完整原文。
 *
 * 边界（刻意留窄，宁缺毋滥）：
 * - 不含「用人单位 / 招聘方」——那两个标签指向的就是雇主本身；
 * - 标签前紧邻「品牌」字样时（vision 把两字段并成 `品牌/发布方：X`）不遮蔽，
 *   否则真雇主品牌会被一并挖掉，该形态由非雇主主体清单（catalog-index）兜底；
 * - 只作用于实体匹配轨。品类展开轨仍读整段原文：发布方字段里单独出现品类词
 *   且本轮无任何具体品牌命中，是极罕见组合，且展开的后果远轻于顶掉主品牌。
 */
const PUBLISHER_FIELD_LABEL_REGEX =
  /发布方|发布者|发布单位|发布主体|发布公司|发布企业|人才经纪人|经纪人|招聘代理|代理招聘/g;

/** 标签前是「品牌」+ 至多 3 个非汉字连接符（`品牌/`、`品牌 / `）→ 复合标签，不遮蔽。 */
const COMPOSITE_BRAND_LABEL_PREFIX = /品牌[^一-龥]{0,3}$/;

function maskPublisherFieldValues(clause: string): string {
  for (const match of clause.matchAll(PUBLISHER_FIELD_LABEL_REGEX)) {
    if (match.index === undefined) continue;
    if (COMPOSITE_BRAND_LABEL_PREFIX.test(clause.slice(0, match.index))) continue;
    return clause.slice(0, match.index);
  }
  return clause;
}

/** 单子句内的实体匹配：全等 token（短别名）+ 长别名包含 + 短英数边界包含。 */
function matchClause(
  clause: string,
  source: BrandResolutionSource,
  index: BrandCatalogIndex,
): ClauseMatch[] {
  // 「发布方」字段值先遮蔽再匹配；sourceText 仍用原子句，归因不丢原文。
  const matchableClause = maskPublisherFieldValues(clause);
  const normalizedClause = normalizeForBrandMatch(matchableClause);
  if (!normalizedClause) return [];

  // 匹配 token：原子句 token ∪ 剥离极性控制词后的 token（让"不要全家"露出短别名本体）。
  const tokens = new Set(buildExactMatchTokens(matchableClause));
  for (const token of buildExactMatchTokens(stripPolarityControlWords(normalizedClause))) {
    tokens.add(token);
  }

  const matches: ClauseMatch[] = [];
  const seenNormalized = new Set<string>();

  for (const candidate of index.candidates) {
    if (seenNormalized.has(candidate.normalized)) continue;

    let matched = false;
    let spanStart = -1;

    if (tokens.has(candidate.normalized)) {
      matched = true;
      spanStart = normalizedClause.indexOf(candidate.normalized);
    } else if (candidate.containEligible && normalizedClause.includes(candidate.normalized)) {
      matched = true;
      spanStart = normalizedClause.indexOf(candidate.normalized);
    } else if (candidate.shortLatinBoundaryEligible) {
      spanStart = findLatinBoundarySpan(normalizedClause, candidate.normalized);
      matched = spanStart >= 0;
    }

    if (!matched) continue;
    if (
      isLowInformationShortLatinMatch({
        normalizedClause,
        normalizedAlias: candidate.normalized,
        source,
        canonicalNormalized: normalizeForBrandMatch(candidate.brandName),
        exactContactLabel:
          normalizedClause === candidate.normalized &&
          (candidate.isCanonical ||
            (/^[A-Z]{2,3}$/u.test(clause.trim()) && candidate.alias === clause.trim())),
      }) ||
      isGeographicNameMatch(normalizedClause, spanStart, candidate.normalized.length) ||
      isCityHomographGeographicMatch(
        candidate.cityHomograph,
        candidate.normalized,
        normalizedClause,
        spanStart,
        candidate.normalized.length,
      ) ||
      isTemporalNumericMatch(normalizedClause, spanStart, candidate.normalized)
    ) {
      continue;
    }
    seenNormalized.add(candidate.normalized);

    const entries = index.byNormalized.get(candidate.normalized) ?? [candidate];
    const negated =
      spanStart >= 0 &&
      isBrandSpanNegated(normalizedClause, spanStart, candidate.normalized.length);
    // 履历语境：老东家自述不是新意向，标记后由 reducer 限制其状态写入。
    const historyContext =
      !negated &&
      spanStart >= 0 &&
      isBrandSpanHistoryContext(normalizedClause, spanStart, candidate.normalized.length);
    // 档位按证据形态定（§3.2）：全等 token 才是 exact 档；包含/边界包含一律 containment 档，
    // 即使命中的是标准名（"肯德基还招吗" 里的 肯德基 是子串证据，不是完全相等证据）。
    matches.push({
      entries,
      matchType: tokens.has(candidate.normalized)
        ? candidate.isCanonical
          ? 'canonical_exact'
          : 'alias_exact'
        : 'alias_containment',
      matchedText: candidate.alias,
      sourceText: clause,
      negated,
      historyContext,
    });
  }

  return matches;
}

/**
 * 短英数别名的 token 边界包含匹配：匹配片段前后不得是英数字符。
 * "kfc松江" 命中 "kfc"；"mcm" 不命中 "mc"。返回片段起点，未命中返回 -1。
 */
function findLatinBoundarySpan(normalizedText: string, alias: string): number {
  let fromIndex = 0;
  for (;;) {
    const start = normalizedText.indexOf(alias, fromIndex);
    if (start < 0) return -1;
    const before = start > 0 ? normalizedText[start - 1] : '';
    const after =
      start + alias.length < normalizedText.length ? normalizedText[start + alias.length] : '';
    const boundaryBefore = !before || !/[a-z0-9]/.test(before);
    const boundaryAfter = !after || !/[a-z0-9]/.test(after);
    if (boundaryBefore && boundaryAfter) return start;
    fromIndex = start + 1;
  }
}

// ==================== 工具入口别名标准化（§6.2 消费方复用） ====================

export interface ResolvedAliasBrand extends BrandCandidate {
  /** 是否经品类词展开而来（品类查询列表须先减去会话 excludedBrands，§3.2）。 */
  viaCategoryExpansion: boolean;
}

export interface AliasResolutionOutcome {
  /** 入口标准化后可执行的唯一标准品牌（含品类展开出的品牌集合）。 */
  applied: ResolvedAliasBrand[];
  rejected: Array<{
    input: string;
    reason: 'unmatched' | 'ambiguous' | 'low_confidence';
    candidates?: BrandCandidate[];
  }>;
}

/**
 * 把工具入参的品牌别名列表解析成唯一标准品牌（§6.2）。
 *
 * 入参是名称参数而非句子：跑同一套匹配管线但不做极性判定；
 * 品类词（"咖啡"）展开为品类品牌，保持已上线的品类召回不回归。
 */
export function resolveBrandAliasInputs(
  inputs: string[],
  catalog: ReadonlyArray<BrandItem>,
): AliasResolutionOutcome {
  const applied = new Map<string, ResolvedAliasBrand>();
  const rejected: AliasResolutionOutcome['rejected'] = [];

  for (const rawInput of inputs) {
    const input = rawInput?.trim();
    if (!input) continue;

    const resolutions = resolveBrands(input, 'user_text', catalog);
    const ambiguous = resolutions.find((r) => r.ambiguous);
    const executable = resolutions.filter(
      (r) => !r.ambiguous && r.canonicalName && r.intentPolarity === 'positive',
    );

    if (executable.length > 0) {
      for (const resolution of executable) {
        const viaCategoryExpansion = resolution.matchType === 'category_expansion';
        const existing = applied.get(resolution.canonicalName!);
        applied.set(resolution.canonicalName!, {
          canonicalName: resolution.canonicalName!,
          brandId: resolution.brandId,
          // 同一品牌被显式点名与品类展开同时命中时，按显式命中处理（不减 excluded）
          viaCategoryExpansion: (existing?.viaCategoryExpansion ?? true) && viaCategoryExpansion,
        });
      }
      continue;
    }
    if (ambiguous) {
      rejected.push({ input, reason: 'ambiguous', candidates: ambiguous.candidates });
      continue;
    }
    rejected.push({ input, reason: 'unmatched' });
  }

  return { applied: Array.from(applied.values()), rejected };
}
