/**
 * 极性确定性规则轨（§5.2）—— 模式清单集中在此，一处维护。
 *
 * 覆盖的高置信模式（有限清单）：
 * - "品牌不限 / 什么品牌都行 / 品牌随便"        → browse_all
 * - "换个品牌 / 换一家 / 换个牌子"              → 品牌为空的 negative（指向当前主品牌，§7.3）
 * - 指示代词排斥 "这个不考虑 / 不要这个 / 这家算了" → 品牌为空的 negative
 * - "不要X / 除了X（都行/都可以）/ X不要 / X算了"  → 对已命中品牌 X 的 negative
 *
 * 其余表达变体与指代链接由 LLM 事实提取轨承担（extract_facts 扩展极性输出）；
 * 两轨对同一品牌冲突时显式否定规则优先。
 */

import type { BrandIntentPolarity } from './brand-resolution.types';

/** 全局品牌控制命中（不指向具体品牌）。 */
export interface GlobalBrandControl {
  polarity: Extract<BrandIntentPolarity, 'negative' | 'browse_all'>;
  matchedText: string;
}

/** browse_all：候选人明确取消品牌限制。裸"都行/随便"歧义太大，一律要求带"品牌/牌子"语境。 */
const BROWSE_ALL_PATTERNS: RegExp[] = [
  /品牌不限|不限品牌|不挑品牌|品牌都(?:行|可以|好|能)|品牌(?:随便|无所谓|没要求|不限制)/,
  /(?:什么|啥|哪个|随便什么)(?:品牌|牌子)都(?:行|可以|好|能)/,
];

/** 品牌为空的 negative："换个品牌"语义上就是排斥当前主品牌（§3.3 设计取舍）。 */
const SWITCH_BRAND_PATTERNS: RegExp[] = [/换个品牌|换一家|换个牌子|换别的品牌|换家品牌/];

/**
 * 指示代词排斥（§5.2 规则轨新增）：输出品牌为空的 negative。
 * 按 §7.3 执行顺序，同轮图片 positive 先立主品牌、空品牌 negative 再把它移入排斥，
 * "发截图 + 配文这个不考虑"这一最常见组合无需 LLM 轨即得到正确终态。
 */
const DEMONSTRATIVE_REJECTION_PATTERNS: RegExp[] = [
  /(?:这个|那个|这家|那家)(?:就|我)?(?:不考虑|不要了?|不去了?|不行|算了|就算了)/,
  /不要(?:这个|那个|这家|那家)/,
];

/** 检测整句中的全局品牌控制表达（browse_all / 品牌为空的 negative）。 */
export function detectGlobalBrandControls(text: string): GlobalBrandControl[] {
  const controls: GlobalBrandControl[] = [];
  for (const pattern of BROWSE_ALL_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      controls.push({ polarity: 'browse_all', matchedText: match[0] });
      break;
    }
  }
  for (const pattern of [...SWITCH_BRAND_PATTERNS, ...DEMONSTRATIVE_REJECTION_PATTERNS]) {
    const match = pattern.exec(text);
    if (match) {
      controls.push({ polarity: 'negative', matchedText: match[0] });
      break;
    }
  }
  return controls;
}

// ==================== 面向已命中品牌的否定判定 ====================

/**
 * 品牌前置否定词（作用于归一化子句里品牌片段之前的窗口）。
 * "要不要/去不去/想不想"是疑问式（查询即意向，positive），须先排除。
 */
const PRECEDING_NEGATION_TAIL = /(?:不要|不想去|不去|不做|不干|不报|别推|排除|除了|不考虑)$/;
const PRECEDING_INTERROGATIVE_TAIL = /(?:要不要|去不去|想不想|做不做|干不干|报不报)$/;

/** 品牌后置否定头（作用于品牌片段之后的窗口）。 */
const FOLLOWING_NEGATION_HEAD = /^(?:就|也|都|我)?(?:不要了?|不去了?|不考虑|不行|算了|就算了)/;

/** “不做/不干/不报”后接政策或班次词（如“不报销健康证”“不做夜班”）并非排斥品牌，仅在独立收尾或带“了”时判否定。 */
const FOLLOWING_ACTION_NEGATION_HEAD =
  /^(?:就|也|都|我)?(?:不做|不干|不报名?)(?:(?:了|啦|吧|啊|呀|哦)?(?:$|[，。！？；;,!?\n\r、])|了)/;

/** “品牌不要人嘛 / 不招人吗”是在问招聘状态，不是表达品牌排斥。 */
const FOLLOWING_HIRING_QUESTION_HEAD =
  /^(?:(?:还)?要不要|(?:还)?要|不要|招不招|招|不招)(?:人|兼职|员工|店员|服务员|小时工)(?:吗|嘛|么|啊|呀|呢)?/;

/** 否定判定的观察窗口（归一化字符数）。 */
const NEGATION_WINDOW = 8;

/**
 * 判断归一化子句中 [spanStart, spanStart+spanLength) 的品牌片段是否处于否定语境。
 *
 * 子句必须已按标点切分（调用方职责），否则"肯德基不要，麦当劳可以"里前一子句的
 * "不要"会误伤后一品牌。
 */
export function isBrandSpanNegated(
  normalizedClause: string,
  spanStart: number,
  spanLength: number,
): boolean {
  const before = normalizedClause.slice(Math.max(0, spanStart - NEGATION_WINDOW), spanStart);
  if (PRECEDING_NEGATION_TAIL.test(before) && !PRECEDING_INTERROGATIVE_TAIL.test(before)) {
    return true;
  }
  const fullAfter = normalizedClause.slice(spanStart + spanLength);
  const after = fullAfter.slice(0, NEGATION_WINDOW);
  if (FOLLOWING_HIRING_QUESTION_HEAD.test(after)) return false;
  return FOLLOWING_NEGATION_HEAD.test(after) || FOLLOWING_ACTION_NEGATION_HEAD.test(fullAfter);
}

// ==================== 履历语境判定 ====================

/**
 * 品牌前置履历标记（作用于品牌片段之前的窗口）：
 * "刚从盒马鲜生做分拣离职" 的 "刚从"、"之前在优衣库" 的 "之前在"。
 */
const HISTORY_PRECEDING_TAIL =
  /(?:(?:刚|才|新)?从|(?:之前|以前|原来|先前|过去|曾经?)(?:在|是|做)?|(?:老东家|上一?家|前东家|上一?份工作?)(?:是|就是|在)?|(?:现在|目前|正在|眼下|当前|如今|这会儿|一直)(?:是)?(?:在|做|干)(?:做|干)?)$/;

/**
 * 品牌后置履历标记（作用于品牌片段之后的窗口，有限清单）：
 * - 完成体："生鲜超市做过理货"、"肯德基干过"、"哈根达斯上过班"
 * - 时长体："优衣库的话有做三个月左右"、"干了两年"
 * - 离职体："盒马鲜生做分拣离职"
 */
const HISTORY_FOLLOWING_HEADS: RegExp[] = [
  /^(?:的话)?(?:也|就|都)?(?:有|是)?[做干待呆上]过/,
  // 现职体："在肯德基上班呢""麦当劳做着呢"——正在做的不是求职意向（badcase 1ptrzpwk）
  /^(?:的话)?(?:也|就|都|还)?(?:上着班|做着|干着|在职|工作着|上班(?:呢|了|的))/,
  /^(?:的话)?(?:也|就|都)?(?:有|是)?[做干待呆][了过]?[0-9一二两三四五六七八九十几半]{1,4}个?(?:月|年|周|天|星期|礼拜)/,
  /^[一-龥a-z0-9]{0,8}(?:离职|辞职)/,
];

/** 履历判定的观察窗口（归一化字符数）：前窗对齐否定窗口，后窗放宽容纳"做分拣离职"类插入语。 */
const HISTORY_WINDOW_BEFORE = 6;
const HISTORY_WINDOW_AFTER = 10;

/**
 * 判断归一化子句中的品牌片段是否处于**履历/过往就职语境**（§5.2 延伸）。
 *
 * 背景：Agent 收资固定会问"之前在哪家公司做过什么岗位"，候选人如实回答老东家
 * （"优衣库的话有做三个月""刚从盒马鲜生做分拣离职"）后，老东家可能经包含匹配
 * 被当作新求职意向、覆盖已确立的 currentBrand。履历提及是记忆性陈述，不是意向切换。
 *
 * 有限清单纪律与否定判定一致：只认高置信模式，判不准交 LLM 轨。
 * 调用方约定同 isBrandSpanNegated：子句必须已按标点切分。
 */
export function isBrandSpanHistoryContext(
  normalizedClause: string,
  spanStart: number,
  spanLength: number,
): boolean {
  const before = normalizedClause.slice(Math.max(0, spanStart - HISTORY_WINDOW_BEFORE), spanStart);
  if (HISTORY_PRECEDING_TAIL.test(before)) return true;
  const after = normalizedClause.slice(
    spanStart + spanLength,
    spanStart + spanLength + HISTORY_WINDOW_AFTER,
  );
  return HISTORY_FOLLOWING_HEADS.some((pattern) => pattern.test(after));
}

/**
 * 匹配前剥离极性控制词，让短别名的全等 token 匹配在否定句里也能露出品牌本体
 * （"不要全家" → "全家"）。只服务匹配通道，极性判定仍在原子句上进行。
 */
const POLARITY_CONTROL_STRIP_REGEX =
  /不要|不想去|不去|不做|不干|不报名?(?!销)|别推|排除|除了|不考虑|不行|就算了|算了|都可以|都行|都能/g;

export function stripPolarityControlWords(normalizedText: string): string {
  return normalizedText.replace(POLARITY_CONTROL_STRIP_REGEX, '');
}

/**
 * 子句切分：按中英文句读标点与换行切分，切出的每段是独立的极性判定单元。
 * 刻意不按空格与点号切——"M Stand" / "M.A.C" 这类品牌名会被拆散。
 */
export function splitClauses(text: string): string[] {
  return text
    .split(/[，。！？；;,!?\n\r、]+/)
    .map((clause) => clause.trim())
    .filter(Boolean);
}
