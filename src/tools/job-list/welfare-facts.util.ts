// business-rules: SW-01, SW-02, SW-08
/**
 * 从 raw job.welfare 派生结构化 WelfareFacts。
 *
 * 历史 badcase 簇 welfare_fabrication：Agent 看到 catering="员工自理"
 * 等字面值后，仍在 reply 中说"公司包吃"——核心原因有两个：
 *  1. 工具回的中文字面值（"员工自理 / 不包吃 / 无"）容易被 LLM 当成弱否定，
 *     在转述时压缩成"有员工餐"
 *  2. 工具完全没返回的字段（班车/夜宵补贴/带薪假 等），LLM 凭训练知识脑补"应该有"
 *
 * 让 LLM 在 render 顶部就看到"福利速览"：明确"有什么/没什么"对照表，
 * 把"工具没说有就不能说"这件事从 prompt 红线层下沉到数据契约层。
 * 保险购买设置与五险一金明细分别保留原始事实，不套用餐宿的有/无归类；
 * 仅候选人主动询问时可引用，不能把保险归入普通可主动引用福利。
 *
 * 同时保留 raw field 渲染（renderWelfareSection 继续输出 detail），banner 只是
 * 高优先级的"先看这里"提示。
 */

/**
 * 福利档位。记忆层的 RecommendedJobWelfareKindSchema 从本常量派生——该 schema
 * 参与 Redis 落盘校验，两边漂移时 getSessionState 的 safeParse 失败会**整份会话
 * 状态归空**（见 session.service.ts 的 EMPTY_SESSION_STATE 分支），只留一条 warn。
 */
import { type WelfareKind } from '@shared-types/welfare.types';
export { WELFARE_KINDS, type WelfareKind } from '@shared-types/welfare.types';

const TRAINING_WORD = /\btraining\b/giu;
const CANDIDATE_PAYMENT_WORDS = [
  '自理',
  '自付',
  '代扣',
  '收取',
  '扣除',
  '承担',
  '另收',
  '自费',
  '扣款',
  '缴纳',
] as const;
const CANDIDATE_PAYMENT_PATTERN =
  /(?:候选人|员工|本人|个人|自行|工资|薪资)[^。；;\n]{0,8}(?:支付|承担|交|付|扣)/u;
const TRAINING_FEE_REFERENCE =
  /(?:(?:该|此|上述|这项|本项)费用|服务费|培训包(?:费用|服务费)?|培训费)/u;
const OTHER_EXPENSE_SUBJECT =
  /(?:工服|制服|健康证|体检|餐饮|员工餐|餐费|住宿|宿舍|交通|押金|社保|保险)/u;

function hasCandidatePaymentClause(text: string): boolean {
  return (
    CANDIDATE_PAYMENT_WORDS.some((word) => text.includes(word)) ||
    CANDIDATE_PAYMENT_PATTERN.test(text)
  );
}

/** 后续整句明确指向同一培训费用（或紧邻后句无其他费用主语）且含付费/扣款条款时，不得改写为补贴。 */
function hasFollowUpTrainingFeePayment(fields: readonly string[], startIndex: number): boolean {
  const sentences: string[] = [];
  let current = '';
  for (let cursor = startIndex; cursor < fields.length; cursor += 1) {
    const token = fields[cursor] ?? '';
    if (cursor % 2 === 1 && /[；;。\n]/u.test(token)) {
      if (current.trim()) sentences.push(current.trim());
      current = '';
    } else {
      current += token;
    }
  }
  if (current.trim()) sentences.push(current.trim());
  return sentences.some((sentence, sentenceIndex) => {
    if (!hasCandidatePaymentClause(sentence)) return false;
    return (
      TRAINING_FEE_REFERENCE.test(sentence) ||
      (sentenceIndex === 0 && !OTHER_EXPENSE_SUBJECT.test(sentence))
    );
  });
}

/** 培训包费用的字段可跨行或带编号，明确自付、收费或扣款时保留原文。 */
export function formatTrainingPackageMemo(memo: unknown): string {
  if (typeof memo !== 'string') return '';
  const fields = memo.split(/([，,；;。\n]+)/u);
  let inTrainingPackage = false;
  let hasTrainingFee = false;
  const rendered = fields.map((field, index) => {
    if (index % 2 === 1) {
      if (/[；;。]/u.test(field)) inTrainingPackage = false;
      return field;
    }
    const feeIndex = field.indexOf('服务费');
    const prefix = (feeIndex < 0 ? field : field.slice(0, feeIndex)).replace(
      TRAINING_WORD,
      '培训包',
    );
    if (prefix.includes('培训包')) inTrainingPackage = true;
    if (!inTrainingPackage || feeIndex < 0) return field;

    const label = prefix.normalize('NFKC').replace(/[\s:()[\]【】\d.、一二三四五六七八九十]/gu, '');
    if (label && !label.endsWith('培训包') && !label.endsWith('培训包说明')) return field;
    inTrainingPackage = false;
    // 同句逗号或紧邻换行常补充付费方与扣款条件（如「服务费50元，候选人自付」「服务费50元\n从工资扣除」）。
    let trailing = '';
    let nextSentenceIndex = -1;
    for (let cursor = index + 1; cursor < fields.length; cursor += 2) {
      const sep = fields[cursor] ?? '';
      const nextPart = fields[cursor + 1] ?? '';
      if (/[；;。]/u.test(sep)) {
        nextSentenceIndex = cursor + 1;
        break;
      }
      if (!nextPart.trim()) continue;
      trailing += sep + nextPart;
      if (cursor >= index + 3) {
        nextSentenceIndex = cursor + 2;
        break;
      }
    }
    const paymentClause = field + trailing;
    if (
      hasCandidatePaymentClause(paymentClause) ||
      (nextSentenceIndex >= 0 && hasFollowUpTrainingFeePayment(fields, nextSentenceIndex))
    )
      return field;
    hasTrainingFee = true;
    return field.replace('服务费', '完成培训后公司发给你的补贴') + '（不用交费）';
  });
  return hasTrainingFee ? rendered.join('').replace(TRAINING_WORD, '培训') : memo;
}

export interface WelfareFacts {
  /** 员工餐：公司直接提供 / 仅给餐补 / 员工自理或明确无 / 未明确 */
  meals: WelfareKind;
  /** 住宿：公司提供宿舍 / 仅给房补 / 员工自理或明确无 / 未明确 */
  accommodation: WelfareKind;
  /** haveInsurance 的购买设置原文；不代表岗位是否提供五险一金。 */
  insurancePurchase: string | null;
  /** insuranceFundList 明确列出的五险一金项目；空列表表示未明确，不表示没有。 */
  insuranceFundItems: string[];
  /** 交通补贴：是否存在 trafficAllowanceSalary */
  hasTrafficAllowance: boolean;
  /** 是否有晋升福利说明 */
  hasPromotionWelfare: boolean;
  /** otherWelfare 数组中的条目（已清洗为非空字符串） */
  otherWelfareItems: string[];
}

const EMPTY_WELFARE_FACTS: WelfareFacts = {
  meals: 'unspecified',
  accommodation: 'unspecified',
  insurancePurchase: null,
  insuranceFundItems: [],
  hasTrafficAllowance: false,
  hasPromotionWelfare: false,
  otherWelfareItems: [],
};

const COMPANY_PROVIDES_TOKENS = new Set([
  '包吃',
  '包住',
  '公司提供',
  '提供员工餐',
  '提供工作餐',
  '提供宿舍',
  '免费住宿',
  '免费工作餐',
  '免费午餐',
  '免费晚餐',
  '公司购买',
  '公司缴纳',
  '公司承担',
]);
const SELF_OR_NONE_TOKENS = new Set([
  '不包吃',
  '不包住',
  '员工自理',
  '自理',
  '无',
  '没有',
  '不购买',
  '不提供',
  '不缴纳',
  '不承担',
]);

function classifyWelfareValue(
  raw: unknown,
  hasAllowance: boolean,
  // 字段缺失/空值时的归类。吃住两项传 'self_or_none'：运营口径
  // "吃和住都在岗位福利中，没有填就默认没有"——welfare 对象存在但没填吃/住，
  // 应直接按"无"答复候选人，而不是 ❓ 未明确 → 转人工。保险不适用该默认
  // （敏感字段，未明确时不得替公司断言"无保险"）。
  defaultKind: WelfareKind = 'unspecified',
): WelfareKind {
  if (raw === null || raw === undefined) {
    return hasAllowance ? 'allowance' : defaultKind;
  }
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) {
    return hasAllowance ? 'allowance' : defaultKind;
  }

  // 完全匹配优先
  if (COMPANY_PROVIDES_TOKENS.has(text)) return 'company';
  if (SELF_OR_NONE_TOKENS.has(text)) {
    // 写"员工自理 / 不包吃" 但同时给了餐补/房补 → 视为补贴
    return hasAllowance ? 'allowance' : 'self_or_none';
  }

  // 负向优先：sponge 实际用 "无餐饮福利"/"无住宿福利" 这类完整描述串，
  // 必须在正向 "购买" 命中前先判否定（否则 "不购买" 会被 "购买" 误判为公司提供）。
  if (/^无|^没有|不包|员工自理|不(购买|提供|缴纳|承担)/.test(text)) {
    return hasAllowance ? 'allowance' : 'self_or_none';
  }
  // 仅补贴：catering/accommodation 取值 "餐饮补贴"/"住宿补贴"
  if (/补贴/.test(text)) {
    return 'allowance';
  }
  // 正向：包吃/包住、公司或"独立日/独立客"(本公司)提供、免费餐宿。
  if (
    /(包吃|包住|(公司|独立[日客])(提供|购买|缴纳|承担)|购买|缴纳|免费(工作|员工)?餐|免费住宿)/.test(
      text,
    )
  ) {
    return 'company';
  }
  return hasAllowance ? 'allowance' : 'unspecified';
}

function hasNumericAllowance(...values: unknown[]): boolean {
  return values.some((v) => {
    if (v === null || v === undefined) return false;
    if (typeof v === 'number') return !Number.isNaN(v) && v > 0;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!trimmed) return false;
      // 数字字符串或形如 "500 元/月"
      return /\d/.test(trimmed);
    }
    return false;
  });
}

/**
 * 顶层入口：从 raw job.welfare 派生 WelfareFacts。
 *
 * 对 raw 结构容忍——任一字段类型异常都退化为 'unspecified'/false，不抛错。
 */
export function extractWelfareFacts(welfare: unknown): WelfareFacts {
  if (!welfare || typeof welfare !== 'object') return { ...EMPTY_WELFARE_FACTS };
  const w = welfare as Record<string, unknown>;

  const cateringAllowance = hasNumericAllowance(w.cateringSalary);
  const accommodationAllowance = hasNumericAllowance(w.accommodationAllowance);
  const trafficAllowance = hasNumericAllowance(w.trafficAllowanceSalary);

  const otherWelfareItems = Array.isArray(w.otherWelfare)
    ? w.otherWelfare
        .map((item: unknown) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item: string) => item.length > 0)
    : [];
  const insurancePurchase =
    typeof w.haveInsurance === 'string' ? w.haveInsurance.trim().replace(/\s+/g, ' ') : '';
  const insuranceFundItems = Array.isArray(w.insuranceFundList)
    ? w.insuranceFundList
        .filter((item: unknown): item is string => typeof item === 'string')
        .map((item: string) => item.trim().replace(/\s+/g, ' '))
        .filter(Boolean)
    : [];

  // welfare 块**确实加载过**（对象非空）时，吃/住缺失才按"无"归类（运营口径：没填=没有）。
  // 空对象 {} 仍归 unspecified——它代表"没有任何信息"而非"填了但为空"，此时替门店
  // 断言"不包吃住"是编造。实测口径：includeWelfare=false 时海绵返回的是 welfare=null
  // （已被上面的 typeof 判断挡在外面），includeWelfare=true 时 catering/accommodation
  // 必然带值，所以本默认在现网基本不触发，是防御性安全网而非主路径。
  const loaded = Object.keys(w).length > 0;
  const missingKind: WelfareKind = loaded ? 'self_or_none' : 'unspecified';

  return {
    meals: classifyWelfareValue(w.catering, cateringAllowance, missingKind),
    accommodation: classifyWelfareValue(w.accommodation, accommodationAllowance, missingKind),
    // 两个独立字段原样供数，不把“独立日不购买”压成“无保险 / 无五险一金”。
    insurancePurchase: insurancePurchase || null,
    insuranceFundItems,
    hasTrafficAllowance: trafficAllowance,
    hasPromotionWelfare:
      typeof w.promotionWelfare === 'string' && w.promotionWelfare.trim().length > 0,
    otherWelfareItems,
  };
}

const KIND_LABEL: Record<WelfareKind, string> = {
  company: '✅ 公司提供',
  allowance: '💵 仅给补贴（不直接提供）',
  self_or_none: '❌ 无（员工自理 / 公司不提供 / 未配置默认无）',
  unspecified: '❓ 未明确',
};

/**
 * 把 WelfareFacts 渲染成给 Agent 看的紧凑速览——餐宿的"员工自理/不提供"
 * 显式标注为 ❌ 无；保险保留购买设置与明细，缺失保持未明确，
 * 让 Agent 不要编造工具没返回的福利项。
 *
 * 返回空字符串表示 welfare 块整个为空，上层不渲染。
 */
export function renderWelfareFactsBanner(facts: WelfareFacts): string {
  // 至少有一个字段被明确表达过才输出 banner（全 unspecified 不污染上下文）
  const hasAnySignal =
    facts.meals !== 'unspecified' ||
    facts.accommodation !== 'unspecified' ||
    facts.insurancePurchase !== null ||
    facts.insuranceFundItems.length > 0 ||
    facts.hasTrafficAllowance ||
    facts.hasPromotionWelfare ||
    facts.otherWelfareItems.length > 0;
  if (!hasAnySignal) return '';

  const lines: string[] = [];
  lines.push(
    '> 🎁 **福利字段速览**（reply 时只能主动引用员工餐/住宿/交通补贴/晋升/其它福利里的"✅ 公司提供"和"💵 仅补贴"项目；"❌ 无"项目不得包装成"有"；保险/社保严禁主动提及）',
  );
  // 本 banner 一出现就是吃/住的最终答案，模型不得再以"岗位没有这个字段"为由转人工。
  // 周报：食宿类缺口 7 项提及全部转人工，而实测 catering/accommodation
  // 在 includeWelfare=true 时 20/20 均有值——转人工发生在"没重查"或"有值仍不敢答"。
  lines.push(
    '> ⚠️ 本速览即员工餐/住宿的**最终事实**：候选人问包不包吃住/有没有员工餐时按上面各项直接答（含"❌ 无"），**不得**将这两项描述为尚未明确或仍需确认，也**不得**为此调 `request_handoff`。「未配置即为无」**只适用于员工餐和住宿这两项**；交通补贴/晋升/其它福利/保险未配置时仍是"未明确"，不得替公司断言"没有"。',
  );
  lines.push(`> - 员工餐：${KIND_LABEL[facts.meals]}`);
  lines.push(`> - 住宿：${KIND_LABEL[facts.accommodation]}`);
  lines.push(
    `> - 保险购买设置（仅候选人主动问时可答，不代表五险一金）：${facts.insurancePurchase ?? '未明确'}`,
  );
  lines.push(
    `> - 五险一金明细（仅候选人主动问时可答）：${facts.insuranceFundItems.length > 0 ? facts.insuranceFundItems.join('、') : '未明确（不能据此断言没有）'}`,
  );
  lines.push(`> - 交通补贴：${facts.hasTrafficAllowance ? '💵 有' : '❓ 未明确'}`);
  if (facts.hasPromotionWelfare) {
    lines.push('> - 晋升福利：✅ 有说明');
  }
  if (facts.otherWelfareItems.length > 0) {
    lines.push(`> - 其它福利：${facts.otherWelfareItems.join('、')}`);
  }
  lines.push('');
  lines.push('');
  return lines.join('\n');
}
