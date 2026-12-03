/**
 * 收资表单的**写路径纯函数**——改表的唯一途径（蓝图 §3）。
 *
 * 全部纯函数、零 IO、零 LLM：入参是旧表单 + 一件事，出参是新表单 + 这件事的结论。
 * 持久化由 memory 侧 service 包一层，审计事件由 tools 侧按返回的 outcome/reason 落
 * `agent_execution_events`（蓝图 §4，零新表零迁移）。
 *
 * ── 类型级不变量（写成断言测试，蓝图 §3 / §10） ───────────────────────────────
 * `filled` 槽位只能被 `applyRecapResult` 的 corrections 或 `applyErrorList` 重开。
 * **任何路径不得对 filled 槽位重复发问**——反复问病根的类型级根治：不是"识别器
 * 碰巧没失灵"，是"在结构上不可能"。
 *
 * ── 与蓝图 §3 四函数清单的偏离（三处，均为落地必需，非扩权） ─────────────────
 * 1. `applyFieldValueProposal` 返回**信封**而非裸表单：蓝图 §4 要求"拒收/disqualify 各落一条
 *    审计事件"，只返回表单则调用方无法区分"拒收了"与"什么都没发生"，审计写不出来；
 * 2. 新增 `recordUnansweredAsks` / `markRecapSent` / `recordConfigDebt` / `escalate` 四个写函数：
 *    `askCount` / `lastRecap` / `configDebts` / `escalatedReason` 是 §2 实体声明的字段，
 *    而"改表的唯一途径是本文件"意味着它们的写入必须在这里，不能散到 service；
 * 3. `applyErrorList` 多收一个 `contract` 参数：D2 规定 applyErrorList 只带展示名时按
 *    labelTitle 匹配，没有契约就匹配不了，只能一律转人工（比 D2 更粗暴）。
 */

import { detectAgeBoundary, type AgeScreeningSignal } from '@resolution/candidate/age';
import { normalizeGenderValue } from '@resolution/candidate/gender';
import { normalizeNumericText } from '@resolution/candidate/numeric-text';
import { isAmbiguousHealthCertificateAnswer } from '@resolution/candidate/health-cert';
import {
  HEALTH_CERTIFICATE_LABELS,
  normalizeHealthCertificateState,
} from '@resolution/candidate/health-certificate-state';
import {
  evaluateBookingNameGate,
  evaluateBookingPhoneGate,
} from '@resolution/candidate/identity-attribution';
import { candidateValuesEquivalent } from '@resolution/candidate/value-equivalence';
import {
  canonicalizeCandidateFieldValue,
  deriveFieldValueFromQuote,
  isValidCandidateFieldShape,
} from '@resolution/candidate/value-shape';
import { numericFactFieldForTitle } from './contract-mapping';
import { declarativeOptionSegments, matchDeclaredOptions } from './option-matching';
import { extractCandidateTexts, type CandidateCorpusOptions } from '@resolution/signal/self-report';
import { resolveOngoingDraftWindow, selectedInterviewPeriodConflicts } from './interview-period';
import { proposeHealthCertificate } from './adapters/health-certificate.adapter';
import type { CandidateFactField, CandidateFactProducer } from '@resolution/candidate/types';
import { verifyCitation } from '@resolution/notary/citation-verifier';
import { isAssistantQuestionConfirmedInDialogue } from '@resolution/notary/dialogue-confirmation';
import { normalizedIncludes } from '@resolution/notary/text-normalization';
import { isAffirmativeAnswer, normalizeShortAnswer } from '@resolution/signal/dialogue';
import { adapterFor, genericAdapter } from './adapters/adapter.registry';
import type { SlotProposal } from './adapters/adapter.types';
import {
  resolveValueRange,
  type BookingCollectionForm,
  type BookingScheduleDraft,
  type ContractFieldDef,
  type FormSlot,
  type IdentitySlotKey,
  type InterviewPeriod,
  type SlotValue,
  verdictOf,
} from './form.types';

// ==================== 常量 ====================

/**
 * 同一槽位允许发问的次数上限。达到上限仍 empty → 转人工（熔断，蓝图 §10 防线 6）。
 * 「同槽 2 问不中 → escalated，第 3 问不存在」——2 是产品口径，不是技术上限。
 */
export const MAX_ASKS_PER_SLOT = 2;

/**
 * 同一槽位允许「真实作答但公证读不懂」的次数上限。第 1 次拒收后模板强制枚举选项
 * 重问一次；第 2 次仍读不懂 → 转人工（unparseable_answer）。与 MAX_ASKS_PER_SLOT
 * 分账：那边计「没搭理」，这边计「答了但系统解不出」。把作答轮当不答轮烧配额，候选人
 * 首次作答就会熔断。
 */
export const MAX_REJECTED_ATTEMPTS_PER_SLOT = 2;

export const ESCALATION_REASONS = {
  /** 同槽问满上限仍拿不到值。 */
  askLimitExhausted: 'ask_limit_exhausted',
  /** 同槽连续真实作答仍无法适配值词表/形态（读不懂两次，人来）。 */
  unparseableAnswer: 'unparseable_answer',
  /** applyErrorList 的字段定位不到槽位（D2：失配不静默）。 */
  errorListUnmapped: 'error_list_unmapped',
  /** 疑似多人会话未被上层按候选人手机号路由（新姓名 + 新手机号成对冲突）。 */
  suspectedMultiPerson: 'suspected_multi_person',
} as const;

export type EscalationReason = (typeof ESCALATION_REASONS)[keyof typeof ESCALATION_REASONS];

// ==================== 提案与结论 ====================

export interface FieldValueProposal {
  /** 归一化后的值。 */
  value: string;
  /** 选项型字段命中的 optionCode；TEXT/FILE 型不带。 */
  optionCodes?: string[];
  /** 候选人原话逐字片段（公证第一问的回查对象）。 */
  sourceText: string;
  /**
   * 署名如实（红线）：确定性适配器从候选人原话复算出的值署 `candidate_quote`
   * （词表口径「自陈 quote 复算」），模型作证的选项署 `model`。禁 `system` 冒名。
   */
  producer: CandidateFactProducer;
  /**
   * 绑定的 Agent 问句原文（R1 作证通道，§10.1「确认可作证」）。
   *
   * 候选人对复述清单 / 针对性提问的肯定应答（"确认""对"）是**本人终审**，但值本体
   * 在**问句**里而不在应答里。带上问句后，身份槽位的"值须逐字落在原话内"改以问句
   * 为基准——这正是 0819 确认死循环的病根：候选人已经确认过了，闸门却因为
   * "对"字里没有住址而判臆造，于是整发清单再问一遍、直到熔断。
   *
   * ⚠️ 出处门第一问不豁免：问句是我方发的，应答必须仍是候选人原话逐字命中，
   * 否则"模型自己编个问句再自己确认"就能绕过公证。
   */
  agentQuestionQuote?: string;
  /**
   * 本提案是候选人**显式改口**（§3 0819 裁定的第三条重开路径）。
   *
   * ⚠️ 只能由**作证者显式声明**（主聊模型字段提案的 `operation='correct'`），
   * 代码不得自行推断——"这句话像不像在改口"是开放语言裁决，属模型
   * （§11 词表禁判语义）。含糊提及不算改口：履历/排除语境不覆盖既有值的既有判例继续适用。
   *
   * 棘轮语义：**对系统单向、对本人双向**。系统/模型的重推任何时候触碰不到 filled 槽位；
   * 本人明确改口可以，但走同一套公证，且 askCount 不清零——防"改一次刷新一次配额"绕过熔断。
   */
  restatement?: boolean;
}

/**
 * 由 runtime 从真实 session 构造的公证运行环境。它不是模型提案的一部分，模型无权
 * 构造或修改这两份可信语料。
 */
export interface FieldValueNotaryContext extends CandidateCorpusOptions {
  /** 候选人可作证语料（已剥引用块与时间后缀）。 */
  candidateTexts: readonly string[];
  /** 完整消息序列，确认问答绑定与身份归属门取证用。 */
  messages: readonly unknown[];
}

export type FieldValueOutcome =
  /** 值已入账（槽位 filled）。 */
  | 'accepted'
  /**
   * 候选人显式改口，已公证并替换在案值（槽位仍 filled，askCount 不变）。
   * 与 accepted 分开是审计要求（§3）：覆盖一个已公证的值是棘轮的例外口，
   * 每一次都必须能单独查出来"谁在什么时候把什么改成了什么"。
   */
  | 'restated'
  | 'reopened'
  /** 值合法但命中筛选条件，本岗不合格（先筛后收）。 */
  | 'disqualified'
  /** 公证不过，零入账。 */
  | 'rejected'
  /** 槽位已 filled 或不在契约内，本次提案不改表。 */
  | 'ignored';

export const PROPOSAL_REJECTION_REASONS = {
  willingnessNeedsConfirmation: 'willingness_needs_confirmation',
  sourceTextNotFound: 'source_text_not_found',
  valueNotInSourceText: 'value_not_in_source_text',
  invalidValueShape: 'invalid_value_shape',
  valueNotInContractVocabulary: 'value_not_in_contract_vocabulary',
  unknownOptionCode: 'unknown_option_code',
  confirmationEvidenceRejected: 'confirmation_evidence_rejected',
  missingAttributionCorpus: 'missing_attribution_corpus',
  identityGateRejected: 'identity_gate_rejected',
  deterministicConflict: 'deterministic_conflict',
  bareAffirmationWithoutQuestion: 'bare_affirmation_without_question',
} as const;

export type FieldValueRejectionReason =
  (typeof PROPOSAL_REJECTION_REASONS)[keyof typeof PROPOSAL_REJECTION_REASONS];

/**
 * 拒收原因里「候选人真实作答、系统读不懂」的子集——公证五步串行保证这三种拒收
 * 发生时出处门已通过（sourceText 逐字命中候选人原话），值是真话只是解不出形态。
 * 出处门自己的拒收（sourceText 缺失/臆造、身份闸）**不在此列**：那是反臆造防线，
 * 不能被"算作答"绕过熔断。调用方据此把这类轮次记 rejectedAttempts 而非烧 askCount。
 */
export const ANSWERED_BUT_UNPARSEABLE_REASONS: ReadonlySet<string> = new Set([
  PROPOSAL_REJECTION_REASONS.valueNotInContractVocabulary,
  PROPOSAL_REJECTION_REASONS.invalidValueShape,
  PROPOSAL_REJECTION_REASONS.unknownOptionCode,
]);

export const PROPOSAL_IGNORE_REASONS = {
  slotNotInContract: 'slot_not_in_contract',
  slotAlreadyFilled: 'slot_already_filled',
  slotDisqualified: 'slot_disqualified',
} as const;

export type ProposalIgnoreReason =
  (typeof PROPOSAL_IGNORE_REASONS)[keyof typeof PROPOSAL_IGNORE_REASONS];

export interface FieldValueProposalResult {
  form: BookingCollectionForm;
  outcome: FieldValueOutcome;
  reason?: FieldValueRejectionReason | ProposalIgnoreReason;
  /** 排障用人类可读说明。不进 PII 观测事件——调用方落审计前自行裁剪。 */
  detail?: string;
}

// ==================== 写路径 1：值写入（filled 棘轮 + 公证五门） ====================

/**
 * 值写入。公证一次、同轮完成（构造性质①）——证据就在手边的当前消息里，
 * 跨轮引文搬运装置整体不需要存在。
 *
 * filled 棘轮先行；随后五门串行，任一步不过即短路：
 * ① **出处门**：sourceText 必须在候选人可作证语料里逐字命中（反臆造主力——模型编不出
 *    一段真实存在过的原话）；身份槽位追加"值本体须落在 sourceText 内"；
 * ② **形态门**：值形状封闭校验（手机号 11 位且非占位号、年龄 14-70、姓名非纯数字……）；
 *    选项型字段的 optionCode 必须是契约选项集的成员；
 * ③ **已知冲突门**：确定性 parser/adapter 明确得出另一个契约值时拒绝；未覆盖不拒绝；
 * ④ **归属门**：身份槽位挂真名闸（打招呼语昵称/引用前缀经理名）与手机号出处闸；
 * ⑤ **先筛后收**：命中 rejectedOptions、或年龄越出契约 min/max 硬区间 → 该槽
 *    disqualified，本岗不再收资。
 *
 * 确定性 parser/adapter 只在能得出明确不同值时否决；未覆盖的正常表达不构成拒收理由。
 */
export function applyFieldValueProposal(
  form: BookingCollectionForm,
  field: ContractFieldDef,
  proposal: FieldValueProposal,
  notaryContext: FieldValueNotaryContext,
): FieldValueProposalResult {
  const slot = form.slots[field.labelId];
  if (!slot) {
    return {
      form,
      outcome: 'ignored',
      reason: PROPOSAL_IGNORE_REASONS.slotNotInContract,
      detail: `labelId ${field.labelId} 不在本表单的契约字段集内`,
    };
  }
  // 棘轮：对系统单向、对本人双向。filled 槽位只有三条合法重开路径——复述改格、
  // applyErrorList 重开、候选人**显式改口**（下方走同一套公证，通过即替换）。
  // 模型/系统的重推在这里被挡死，这是"反复问"的类型级根治。
  if (slot.state === 'filled' && !proposal.restatement) {
    return {
      form,
      outcome: 'ignored',
      reason: PROPOSAL_IGNORE_REASONS.slotAlreadyFilled,
      detail: `labelId ${field.labelId} 已办结，重写须走复述改格 / applyErrorList 重开 / 候选人显式改口`,
    };
  }
  const reopening = slot.state === 'disqualified';
  if (reopening) {
    const decision = willingnessCorrection(form, field, slot.value?.value, proposal, notaryContext);
    if (decision === 'clarify') {
      return reject(
        form,
        PROPOSAL_REJECTION_REASONS.willingnessNeedsConfirmation,
        '候选人主动询问更改意愿，但尚未确认自己的决定',
      );
    }
    if (decision === 'locked') {
      return {
        form,
        outcome: 'ignored',
        reason: PROPOSAL_IGNORE_REASONS.slotDisqualified,
        detail: `labelId ${field.labelId} 已判不合格，不再收资`,
      };
    }
  }

  const identityKey = field.systemField;

  // ── ① 出处门 ──
  const sourceText = proposal.sourceText.trim();
  if (!sourceText) {
    return reject(form, PROPOSAL_REJECTION_REASONS.sourceTextNotFound, '证据文本为空');
  }
  if (!verifyCitation({ quote: sourceText }, notaryContext.candidateTexts).verified) {
    return reject(
      form,
      PROPOSAL_REJECTION_REASONS.sourceTextNotFound,
      'sourceText 未出现在候选人原文',
    );
  }
  // 值本体的基准文本：带 R1 问句时以问句为准（确认式作证），否则以候选人原话为准。
  const valueBearingText = proposal.agentQuestionQuote?.trim() || sourceText;
  const agentQuestionQuote = proposal.agentQuestionQuote?.trim();
  if (agentQuestionQuote) {
    if (
      !isAssistantQuestionConfirmedInDialogue(
        agentQuestionQuote,
        sourceText,
        notaryContext.messages,
      )
    ) {
      return reject(
        form,
        PROPOSAL_REJECTION_REASONS.confirmationEvidenceRejected,
        '确认问句与候选人肯定应答未在真实相邻对话中找到',
      );
    }
  }
  if (
    identityKey &&
    !valueContainedInSource(identityKey, proposal.value, valueBearingText) &&
    !valueDerivableFromSource(identityKey, proposal.value, valueBearingText)
  ) {
    return reject(
      form,
      PROPOSAL_REJECTION_REASONS.valueNotInSourceText,
      proposal.agentQuestionQuote
        ? `身份槽位 ${identityKey} 的确认问句未逐字含该值`
        : `身份槽位 ${identityKey} 的原话未逐字含该值`,
    );
  }

  // ── ② 形态门 ──
  // 数值族先落规范形（去 cm/kg/岁、斤→kg），再进契约词表与形态判据：身份四槽按
  // systemField 认，身高/体重按标题词面认。归不出形态（"75年""20"）即形状非法。
  const factField = identityKey ? IDENTITY_TO_FACT_FIELD[identityKey] : null;
  const shapeField = factField ?? numericFactFieldForTitle(field.labelTitle);
  const canonicalValue = shapeField
    ? canonicalizeCandidateFieldValue(shapeField, proposal.value)
    : proposal.value;
  if (canonicalValue === null) {
    return reject(
      form,
      PROPOSAL_REJECTION_REASONS.invalidValueShape,
      `值形状非法: ${proposal.value}`,
    );
  }
  const normalized: FieldValueProposal =
    canonicalValue === proposal.value ? proposal : { ...proposal, value: canonicalValue };

  const contractValueRejection = validateContractValue(
    field,
    normalized.value,
    normalized.optionCodes,
  );
  if (contractValueRejection) {
    return reject(form, contractValueRejection.reason, contractValueRejection.detail);
  }

  if (factField && !isValidCandidateFieldShape(factField, normalized.value)) {
    return reject(
      form,
      PROPOSAL_REJECTION_REASONS.invalidValueShape,
      `值形状非法: ${proposal.value}`,
    );
  }

  // 确定性 parser/adapter 只做**已知冲突否决器**：能从原话明确得出另一个值才拒；
  // 没覆盖该表达时返回 null，不降级、不触发 recap，也不建立第二套开放语义判官。
  const deterministicConflict = findDeterministicConflict(
    field,
    normalized,
    valueBearingText,
    shapeField,
  );
  if (deterministicConflict) {
    return reject(form, PROPOSAL_REJECTION_REASONS.deterministicConflict, deterministicConflict);
  }

  // ── ①′ 空引文门（非身份字段） ──
  // 出处门只证明「这几个字候选人说过」。「是的」「对」这类纯短答任何对话里都找得到，
  // 单独拿来作证等于没有证据：值既不在引文里、适配器也算不出来，就只剩模型的自述。
  // 身份字段已由值本体门覆盖；这里补齐非身份字段。真正的短答确认走 agentQuestionQuote
  // 绑定真实相邻问句（值在问句里），不在这里放行。
  if (
    !identityKey &&
    !agentQuestionQuote &&
    normalized.producer === 'model' &&
    isAffirmativeAnswer(normalizeShortAnswer(sourceText)) &&
    !normalizedIncludes(sourceText, normalized.value) &&
    !adapterDerivesProposalValue(field, normalized, sourceText, shapeField)
  ) {
    return reject(
      form,
      PROPOSAL_REJECTION_REASONS.bareAffirmationWithoutQuestion,
      `quote「${sourceText}」只是纯短答、本身不含值，且未绑定字段问句`,
    );
  }

  // ── ③ 归属门（身份槽位专属） ──
  if (identityKey === 'name' || identityKey === 'phone') {
    if (notaryContext.messages.length === 0) {
      return reject(
        form,
        PROPOSAL_REJECTION_REASONS.missingAttributionCorpus,
        `身份槽位 ${identityKey} 缺少对话归属取证语料`,
      );
    }
    if (!agentQuestionQuote) {
      const gate =
        identityKey === 'name'
          ? evaluateBookingNameGate(proposal.value, notaryContext.messages)
          : evaluateBookingPhoneGate(proposal.value, notaryContext.messages, notaryContext);
      if (gate.decision !== 'allow') {
        return reject(form, PROPOSAL_REJECTION_REASONS.identityGateRejected, gate.reason);
      }
    }
  }

  const value: SlotValue = {
    value: normalized.value,
    ...(normalized.optionCodes?.length ? { optionCodes: [...normalized.optionCodes] } : {}),
    sourceText,
    producer: normalized.producer,
  };

  // ── ⑤ 先筛后收 ──
  const screening = screenValue(field, normalized.value, normalized.optionCodes, genderOf(form));
  if (screening) {
    if (reopening)
      return {
        form,
        outcome: 'ignored',
        reason: PROPOSAL_IGNORE_REASONS.slotDisqualified,
        detail: screening,
      };
    return {
      form: withSlot(form, {
        labelId: field.labelId,
        state: 'disqualified',
        value,
        askCount: slot.askCount,
      }),
      outcome: 'disqualified',
      detail: screening,
    };
  }

  const wasFilled = slot.state === 'filled';
  return {
    form: withSlot(form, {
      labelId: field.labelId,
      state: 'filled',
      value,
      // askCount 不清零：改口不是"系统没问到"，重开后仍受同槽熔断约束。
      askCount: slot.askCount,
    }),
    outcome: reopening ? 'reopened' : wasFilled ? 'restated' : 'accepted',
    detail:
      wasFilled || reopening
        ? `labelId ${field.labelId} 候选人显式改口：「${slot.value?.value ?? ''}」→「${normalized.value}」`
        : undefined,
  };
}

/** 精确匹配字段契约的意愿标题，未知标题及工作经历等客观字段保持锁定。 */
const REOPENABLE_WORK_TITLES = new Set([
  '工作内容接受度',
  '是否接受工作内容',
  '通勤接受度',
  '是否接受通勤',
  '是否接受排班',
  '是否接受住宿',
  '是否接受一定范围内门店调度',
  '排班接受度',
  '周末两天是否在岗',
  '每天可工作时间段',
  '要求做到年后',
]);

/** 只开放契约中的意愿选项，旧证件状态、身份四槽及其他客观字段不受更正影响。 */
function willingnessCorrection(
  form: BookingCollectionForm,
  field: ContractFieldDef,
  previous: string | undefined,
  proposal: FieldValueProposal,
  notary: FieldValueNotaryContext,
): 'locked' | 'clarify' | 'proceed' {
  if (
    form.workOrderId ||
    form.escalatedReason ||
    !proposal.restatement ||
    proposal.agentQuestionQuote ||
    field.systemField ||
    (field.fieldType !== 'SINGLE_OPTION' && field.fieldType !== 'MULTIPLE_OPTION')
  )
    return 'locked';
  const isHealthWillingness =
    adapterFor(field) === proposeHealthCertificate &&
    normalizeHealthCertificateState(previous) ===
      HEALTH_CERTIFICATE_LABELS.rejects_local_application &&
    normalizeHealthCertificateState(proposal.value) ===
      HEALTH_CERTIFICATE_LABELS.accepts_local_application;
  if (!isHealthWillingness && !REOPENABLE_WORK_TITLES.has(field.labelTitle.trim())) return 'locked';
  const selected = new Set(proposal.optionCodes);
  if (
    !selected.size ||
    [...selected].some(
      (code) => !field.acceptedOptions.some((option) => option.optionCode === code),
    )
  )
    return 'locked';

  let start = notary.messages.length;
  while (start > 0 && (notary.messages[start - 1] as { role?: string } | null)?.role === 'user')
    start--;
  const currentAnswers = extractCandidateTexts(notary.messages.slice(start), notary);
  // 从末条往前：后一个同字段答复优先，地点或其他字段的续句不丢掉已经提交的原话。
  for (const answer of currentAnswers.reverse()) {
    const cited = verifyCitation({ quote: proposal.sourceText }, [answer]).verified;
    const statement = declarativeOptionSegments(answer).find(
      (segment) => verifyCitation({ quote: proposal.sourceText }, [segment]).verified,
    );
    if (cited && !statement) return 'clarify';
    if (isHealthWillingness) {
      const derived = proposeHealthCertificate({ field, candidateText: answer, answerBound: true });
      if (derived && !deterministicValuesAgree(derived, proposal, null)) return 'locked';
      if (statement)
        return adapterDerivesProposalValue(field, proposal, statement, null) ? 'proceed' : 'locked';
    } else {
      const options = matchDeclaredOptions(field, answer);
      if (options.some(({ option }) => !selected.has(option.optionCode))) return 'locked';
      if (statement) {
        const evidence = matchDeclaredOptions(field, statement);
        return evidence.length === selected.size &&
          evidence.every(
            ({ option }) =>
              selected.has(option.optionCode) &&
              verifyCitation({ quote: option.optionLabel }, [proposal.sourceText]).verified,
          )
          ? 'proceed'
          : 'locked';
      }
    }
  }
  return 'locked';
}

/**
 * 表单在案的候选人性别（分性别值域筛的判据输入）。
 *
 * 只认已 filled 的性别槽位——正在收的、被筛掉的都不作数。取不到返回 null，
 * 此时分性别值域整体不参与判决（`resolveValueRange` 的漏斗优先取舍）。
 */
function genderOf(form: BookingCollectionForm): 'MALE' | 'FEMALE' | null {
  for (const slot of Object.values(form.slots)) {
    if (slot.systemField !== 'gender' || slot.state !== 'filled' || !slot.value) continue;
    const normalized = normalizeGenderValue(slot.value.value);
    if (normalized === '男') return 'MALE';
    if (normalized === '女') return 'FEMALE';
  }
  return null;
}

// ==================== 写路径 2：提交前复述的结果回写 ====================

export type RecapResult = { affirmed: true } | { corrections: number[] };

/**
 * 提交前复述的结果回写（构造性质②的落地面，D3 全程只复述一次）。
 *
 * - 「认」→ 在 lastRecap 上持久化确认回执，放行当前轮或后续选时间轮提交；
 * - 「改某格」→ 该格重开（state=empty），**askCount 不清零**：候选人改口不是系统
 *   没问到，重开后仍受同槽熔断约束，避免"改一次刷新一次配额"绕过熔断。
 *
 * 只允许改 `lastRecap` 在案的槽位——复述里没出现过的格子不可能被这句"不对"指向
 * （蓝图 §10 防线 2：「不对，电话错了」精确重开一格，其余格不动）。
 */
export function applyRecapResult(
  form: BookingCollectionForm,
  result: RecapResult,
): BookingCollectionForm {
  if ('affirmed' in result) {
    if (!form.lastRecap || form.lastRecap.affirmed) return form;
    return { ...form, lastRecap: { ...form.lastRecap, affirmed: true } };
  }

  const recapped = new Set(form.lastRecap?.labelIds ?? []);
  const targets = result.corrections.filter(
    (labelId) => recapped.has(labelId) && form.slots[labelId]?.state === 'filled',
  );
  if (targets.length === 0) return form;

  const slots = { ...form.slots };
  for (const labelId of targets) {
    const { systemField } = slots[labelId];
    slots[labelId] = {
      labelId,
      ...(systemField ? { systemField } : {}),
      state: 'empty',
      askCount: slots[labelId].askCount,
    };
  }
  return withoutRecap({ ...form, slots });
}

// ==================== 写路径 3：entryUser applyErrorList 回写 ====================

export interface SubmissionError {
  /** 契约回传的 labelId（诉求 #2）。优先按它定位。 */
  labelId?: number;
  /** 只有展示名时的兜底匹配基准（D2）。 */
  field?: string;
  msg: string;
}

/**
 * 报名网关 applyErrorList 回写（蓝图 §10 防线 5「死锁终结」）。
 *
 * 每条错误按 labelId 定位重开该槽；定位不到 → escalatedReason，**不静默**
 * （D2：失配是唯一保留的必转人工特判）。回写后 verdictOf 必回到 collecting 或
 * escalated——"永卡 ready"在结构上不可能。
 */
export function applyErrorList(
  form: BookingCollectionForm,
  errors: readonly SubmissionError[],
  contract: readonly ContractFieldDef[],
): BookingCollectionForm {
  if (errors.length === 0) return form;

  const slots = { ...form.slots };
  const unmapped: string[] = [];
  let reopened = 0;

  for (const error of errors) {
    const labelId = resolveErrorLabelId(error, contract, slots);
    if (labelId === null) {
      unmapped.push(error.field ?? `labelId=${error.labelId ?? 'unknown'}`);
      continue;
    }
    const { systemField } = slots[labelId];
    slots[labelId] = {
      labelId,
      ...(systemField ? { systemField } : {}),
      state: 'empty',
      askCount: slots[labelId].askCount,
    };
    reopened += 1;
  }

  const next: BookingCollectionForm = reopened > 0 ? withoutRecap({ ...form, slots }) : { ...form };
  if (unmapped.length === 0) return next;
  return {
    ...next,
    escalatedReason: `${ESCALATION_REASONS.errorListUnmapped}: ${unmapped.join('、')}`,
  };
}

// ==================== 写路径 4：提交成功 ====================

/** 报名成功：落 workOrderId（不可推导的外部事实），verdict 随之变 submitted。 */
export function markSubmitted(
  form: BookingCollectionForm,
  workOrderId: number,
): BookingCollectionForm {
  return { ...form, workOrderId };
}

// ==================== 写路径 5-8：账面字段 ====================

/**
 * 把上一条**实际送达**的提问登记为「候选人本轮仍未补齐」（熔断计数，蓝图 §10 防线 6）。
 *
 * 本函数不登记 precheck 计划生成的模板，只接收调用方从真实 assistant 对话中核出的槽位。
 * 同一候选人回复回合用 `turnId` 去重，避免模型在一轮内重试工具时重复消耗配额。
 * 第 2 次实际提问后仍 empty 即转人工——第 3 问不存在。
 */
export function recordUnansweredAsks(
  form: BookingCollectionForm,
  labelIds: readonly number[],
  turnId?: string,
): { form: BookingCollectionForm; recorded: number[]; exhausted: number[] } {
  const slots = { ...form.slots };
  const recorded: number[] = [];
  const exhausted: number[] = [];

  for (const labelId of labelIds) {
    const slot = slots[labelId];
    if (!slot || slot.state !== 'empty') continue;
    if (turnId && slot.lastAskCountedTurnId === turnId) continue;
    const askCount = slot.askCount + 1;
    slots[labelId] = {
      ...slot,
      askCount,
      ...(turnId ? { lastAskCountedTurnId: turnId } : {}),
    };
    recorded.push(labelId);
    if (askCount >= MAX_ASKS_PER_SLOT) {
      exhausted.push(labelId);
    }
  }

  const next: BookingCollectionForm = { ...form, slots };
  if (exhausted.length === 0) return { form: next, recorded, exhausted };
  return {
    form: {
      ...next,
      escalatedReason:
        form.escalatedReason ?? `${ESCALATION_REASONS.askLimitExhausted}: ${exhausted.join('、')}`,
    },
    recorded,
    exhausted,
  };
}

/**
 * 把「候选人真实作答但公证在值词表/形态门拒收」的槽位记一笔 rejectedAttempts
 * （蓝图 §10 防线 6 的姊妹账）。达到 MAX_REJECTED_ATTEMPTS_PER_SLOT → 表级
 * escalatedReason=unparseable_answer。与 askCount 分账：作答轮不烧发问配额，否则模板重发
 * 两次就把配额烧光、候选人首次作答失败即熔断。
 *
 * 双重去重，两道挡两种重复：
 * 1. `turnId` 挡同回合——模型在一轮内重试 precheck 时原样重投同一句作答；
 * 2. `answerKeys` 内容指纹挡跨回合——候选人贴回的模板滞留证据窗，被逐轮重新解析拒收。
 *
 * 配额语义是「两次不同的作答」。`answerKeys` 缺省时退回纯回合去重。
 */
export function recordRejectedAttempts(
  form: BookingCollectionForm,
  labelIds: readonly number[],
  turnId?: string,
  answerKeys?: ReadonlyMap<number, string>,
): { form: BookingCollectionForm; exhausted: number[]; counted: number[] } {
  const slots = { ...form.slots };
  const exhausted: number[] = [];
  const counted: number[] = [];
  for (const labelId of new Set(labelIds)) {
    const slot = slots[labelId];
    // 拒收零入账，槽位应仍 empty；同轮已被其它通道写成 filled/disqualified 的不记。
    if (!slot || slot.state !== 'empty') continue;
    if (turnId && slot.lastRejectionCountedTurnId === turnId) continue;

    // 同一句作答不论隔了几轮、被哪条通道重新捡起来，都只烧一次配额。
    const answerKey = answerKeys?.get(labelId);
    const countedKeys = slot.countedRejectionKeys ?? [];
    if (answerKey && countedKeys.includes(answerKey)) continue;

    const rejectedAttempts = (slot.rejectedAttempts ?? 0) + 1;
    slots[labelId] = {
      ...slot,
      rejectedAttempts,
      ...(turnId ? { lastRejectionCountedTurnId: turnId } : {}),
      // 只留最近 MAX_REJECTED_ATTEMPTS_PER_SLOT 条：熔断就在这个数上，留更多没有用途。
      ...(answerKey
        ? {
            countedRejectionKeys: [...countedKeys, answerKey].slice(
              -MAX_REJECTED_ATTEMPTS_PER_SLOT,
            ),
          }
        : {}),
    };
    counted.push(labelId);
    if (rejectedAttempts >= MAX_REJECTED_ATTEMPTS_PER_SLOT) {
      exhausted.push(labelId);
    }
  }
  const next: BookingCollectionForm = { ...form, slots };
  if (exhausted.length === 0) return { form: next, exhausted, counted };
  return {
    form: {
      ...next,
      escalatedReason:
        form.escalatedReason ?? `${ESCALATION_REASONS.unparseableAnswer}: ${exhausted.join('、')}`,
    },
    exhausted,
    counted,
  };
}

/**
 * `ask_limit_exhausted` / `unparseable_answer` 是由「指定槽位仍 empty」派生的
 * 可恢复人工原因。候选人后来补齐或契约移除对应槽位时，逐项解除；
 * 其他人工原因（疑似多人 / errorList 失配 / 空契约）一律不动。
 */
export function reconcileAskLimitEscalation(form: BookingCollectionForm): BookingCollectionForm {
  const parsed = parseRecoverableEscalation(form.escalatedReason);
  if (!parsed) return form;
  const unresolved = parsed.ids.filter((labelId) => form.slots[labelId]?.state === 'empty');
  if (unresolved.length === parsed.ids.length) return form;
  if (unresolved.length > 0) {
    return {
      ...form,
      escalatedReason: `${parsed.prefix}: ${unresolved.join('、')}`,
    };
  }
  const { escalatedReason: _resolvedReason, ...rest } = form;
  return rest;
}

/**
 * 上层已用候选人原话中的手机号显式选中这张表单时，旧版“疑似多人”熔断可安全解除。
 * 其它人工原因仍不可恢复；若这次路由仍选错人，后续姓名 + 手机号冲突检测会再次熔断。
 */
export function reconcileExplicitCandidateRouting(
  form: BookingCollectionForm,
): BookingCollectionForm {
  if (form.escalatedReason !== ESCALATION_REASONS.suspectedMultiPerson) return form;
  const { escalatedReason: _legacyMultiPersonEscalation, ...rest } = form;
  return rest;
}

/**
 * 筛选终局优先：表内已有 disqualified 槽位时，可恢复型收资熔断（同槽问满/读不懂）
 * 让位，使 verdict 落到 disqualified → 拒绝话术 + 转岗，而不是把一个已确定不合格的
 * 候选人转给人工去"继续收资"：年龄已被值域正确筛掉的人若因另一槽熔断走 handoff，
 * 本该发出的转岗承接就被压掉了。
 * 不可恢复原因（疑似多人 / errorList 失配 / 空契约）不让位——那些即使换岗也需要人工。
 */
export function yieldRecoverableEscalationToScreening(
  form: BookingCollectionForm,
): BookingCollectionForm {
  if (!parseRecoverableEscalation(form.escalatedReason)) return form;
  const hasDisqualified = Object.values(form.slots).some((slot) => slot.state === 'disqualified');
  if (!hasDisqualified) return form;
  const { escalatedReason: _yielded, ...rest } = form;
  return rest;
}

/**
 * 旧表单的 askCount 来自 precheck 计划而非真实送达，不能沿用到 v2。
 * 首次加载时只迁移问询账：清零旧计数、清掉旧 ask-limit 原因；其它槽值和人工原因保持。
 */
export function migrateAskTracking(form: BookingCollectionForm): BookingCollectionForm {
  if (form.askTrackingVersion === 2) return form;
  const slots = Object.fromEntries(
    Object.entries(form.slots).map(([labelId, slot]) => {
      const { lastAskCountedTurnId: _legacyReceipt, ...rest } = slot;
      return [labelId, { ...rest, askCount: 0 }];
    }),
  ) as BookingCollectionForm['slots'];
  const migrated = { ...form, askTrackingVersion: 2 as const, slots };
  if (!parseRecoverableEscalation(migrated.escalatedReason)) return migrated;
  const { escalatedReason: _legacyAskLimit, ...rest } = migrated;
  return rest;
}

/**
 * 档案预填（蓝图「记忆→表单预填」：跨岗不重复盘问）。
 *
 * 为什么不走 `applyFieldValueProposal` 的公证：公证第一问验的是**本轮**证据窗里有没有这段原话，
 * 而档案值是**之前某一轮**收的——它当时已经过一次公证才进的记忆。拿本轮语料去验
 * 一句上周说的话，结论必然是"查无此话"，于是每开一张新表就把人重问一遍。
 *
 * 安全边界（缺一不可）：
 * 1. **只收已公证过的档案值**——调用方按 producer 白名单过滤（模型自报的、
 *    unknown 档的一律不进，防 badcase 6e9ar9gd 族"臆造档案经沿用洗白"）；
 * 2. **署名如实**：producer 记 `archive`——它不是本人本轮说的；sourceText 记原始
 *    出处并加 `档案：` 前缀，回查时一眼
 *    看出这不是本轮原话；
 * 3. **必经复述求证**：预填值落 filled，而提交前复述覆盖全部 filled 槽位——
 *    候选人一定会看到它并有机会说"不对"（这就是"带值求证"的兑现处）；
 * 4. **不覆盖任何已有值**：只填空槽。本轮亲口说的、已判不合格的都不动。
 * 5. **同账号内**（§11 红线）：作用域由表单 key 的 corpId 保证，跨托管账号是另一张表，
 *    档案带不过去——跨账号接触天然视为首次接触。
 * 6. **过先筛后收**：档案值同样要过 `screenValue`（值域 / rejectedOptions）。命中即**不预填、留空**，
 *    而不是直接判不合格——档案是上周的话，判人不合格必须由本人本轮亲口说的值触发。
 *    不筛的后果已实测：上个岗位的 47 岁直接填进 23-40 岗、17 岁填进 18-50 岗，槽位 filled、
 *    表单 ready、booking 送出被海绵拒「年龄不符」（2026-09-08 近 3 天 5 张海绵拒年龄里 3 张归此）。
 */
export function seedArchiveValue(
  form: BookingCollectionForm,
  field: ContractFieldDef,
  archived: { value: string; optionCodes?: string[]; evidence?: string },
): BookingCollectionForm {
  const slot = form.slots[field.labelId];
  if (!slot || slot.state !== 'empty') return form;
  const value = archived.value.trim();
  if (!value) return form;
  if (validateContractValue(field, value, archived.optionCodes)) return form;
  if (screenValue(field, value, archived.optionCodes, genderOf(form))) return form;

  return withSlot(form, {
    labelId: field.labelId,
    state: 'filled',
    value: {
      value,
      ...(archived.optionCodes?.length ? { optionCodes: [...archived.optionCodes] } : {}),
      sourceText: `档案：${archived.evidence?.trim() || value}`,
      producer: 'archive',
    },
    askCount: slot.askCount,
  });
}

/** 该槽位的值是否来自档案预填（复述话术可据此加「如有误请改」语气）。 */
export function isArchiveSeeded(form: BookingCollectionForm, labelId: number): boolean {
  return form.slots[labelId]?.value?.producer === 'archive';
}

/**
 * 已填年龄相对岗位值域的边界信号（`detectAgeBoundary` 的表单版）。
 *
 * `screenValue` 只在 `hard_reject` 时判不合格，`boundary`（超上限 ≤3 岁 / 低下限 ≤2 岁且 ≥23 岁）
 * 照常落槽——这是刻意的弹性，留给人工裁量破例。但海绵报名接口按硬区间拒，弹性带的表单
 * 送去 booking 必败（2026-09-08 实测：36 岁 / 18-35 两个岗位各败一次）。precheck 用本函数
 * 在 ready 之前把弹性带截住转人工，而不是让它流到一次注定失败的 API 调用。
 *
 * 返回 null = 年龄未填 / 契约无值域 / 分性别值域但性别未知（与 `resolveValueRange` 同一取舍）。
 * 契约由调用方传入（precheck 持有本轮实时契约），不读 `contractSnapshot`——旧存量表单可能缺它。
 */
export function ageBoundarySignalOf(
  form: BookingCollectionForm,
  contract: readonly ContractFieldDef[],
): AgeScreeningSignal | null {
  const field = contract.find((item) => item.systemField === 'age');
  const slot = field ? form.slots[field.labelId] : undefined;
  if (!field || !slot || slot.state !== 'filled' || !slot.value) return null;
  const range = resolveValueRange(field.valueSpec, genderOf(form));
  if (!range) return null;
  const candidateAge = parseLeadingNumber(slot.value.value);
  if (candidateAge === null) return null;
  return detectAgeBoundary({ candidateAge, range });
}

/** 提交前复述落账——「不对」才能定位改哪格。 */
export function markRecapSent(
  form: BookingCollectionForm,
  labelIds: readonly number[],
): BookingCollectionForm {
  return { ...form, lastRecap: { labelIds: [...labelIds] } };
}

export interface LiveBookableInterviewSlot {
  date: string;
  bookingAllowed: boolean;
  interviewTime?: string;
  /** 窗口起止（HH:mm）。窗口制岗位据此放行候选人约定的窗口内时刻。 */
  startTime?: string;
  endTime?: string;
  /** true 表示 `[startTime, endTime]` 内任意时刻都可约，interviewTime 只是默认起点。 */
  interviewTimeFlexible?: boolean;
}

/**
 * 用本轮实时面试窗口复验并更新岗位级预约草稿。它不创建 FormSlot，也不碰资料 recap：
 * 两条授权管道只在最终提交闸门汇合。
 */
export function reconcileScheduleDraft(
  form: BookingCollectionForm,
  input: {
    waitNotice: boolean;
    liveSlots: readonly LiveBookableInterviewSlot[];
    candidateTexts: readonly string[];
    requestedDate?: string;
    requestedPeriod?: InterviewPeriod;
    selectedInterviewTime?: string;
    hasExplicitClockRequest?: boolean;
    sourceText?: string;
  },
): BookingCollectionForm {
  if (input.waitNotice) return withoutScheduleDraft(form);

  const liveSelectedTimes = new Set(
    input.liveSlots
      .filter((slot) => slot.bookingAllowed && slot.interviewTime)
      .map((slot) => slot.interviewTime as string),
  );
  const findLiveSlot = (time?: string): LiveBookableInterviewSlot | undefined =>
    time
      ? input.liveSlots.find((slot) => slot.bookingAllowed && slot.interviewTime === time)
      : undefined;
  let previous = revalidateExistingScheduleDraft(
    form.scheduleDraft,
    liveSelectedTimes,
    input.liveSlots,
  );
  const sourceText = input.sourceText?.trim();
  const hasTrustedNewSelection = Boolean(
    sourceText && verifyCitation({ quote: sourceText }, input.candidateTexts).verified,
  );

  if (!hasTrustedNewSelection) {
    return replaceScheduleDraft(form, previous);
  }

  const explicitSelected = input.selectedInterviewTime?.trim();
  const hasExplicitValidSelection = Boolean(
    explicitSelected && liveSelectedTimes.has(explicitSelected),
  );
  const effectivePeriod =
    input.requestedPeriod ??
    (!input.hasExplicitClockRequest &&
    !hasExplicitValidSelection &&
    input.requestedDate &&
    input.requestedDate === previous?.requestedDate
      ? previous.requestedPeriod
      : undefined);

  if (
    previous?.selectedInterviewTime &&
    selectedInterviewPeriodConflicts({
      time: previous.selectedInterviewTime,
      current: sourceText,
      slot: input.hasExplicitClockRequest
        ? findLiveSlot(previous.selectedInterviewTime)
        : undefined,
      explicitPeriod: effectivePeriod,
    })
  ) {
    const { selectedInterviewTime: _superseded, ...dateOnly } = previous;
    previous = dateOnly;
  }
  const requestedDate = input.requestedDate?.trim() || previous?.requestedDate || undefined;
  let selectedInterviewTime = hasExplicitValidSelection ? explicitSelected : undefined;

  if (
    !explicitSelected &&
    !input.hasExplicitClockRequest &&
    !input.requestedPeriod &&
    requestedDate &&
    requestedDate === previous?.requestedDate &&
    previous.selectedInterviewTime
  ) {
    return replaceScheduleDraft(form, previous);
  }

  if (!selectedInterviewTime && !input.hasExplicitClockRequest && requestedDate) {
    const onDate = input.liveSlots
      .filter(
        (slot) =>
          slot.date === requestedDate &&
          slot.bookingAllowed &&
          slot.interviewTime &&
          liveSelectedTimes.has(slot.interviewTime),
      )
      .map((slot) => slot.interviewTime as string);
    // 同一日期唯一可约 slot 才能自动落具体时间；多个时段必须继续让候选人选择。
    if (onDate.length === 1) selectedInterviewTime = onDate[0];
  }

  if (
    selectedInterviewPeriodConflicts({
      time: selectedInterviewTime,
      current: sourceText,
      slot: input.hasExplicitClockRequest ? findLiveSlot(selectedInterviewTime) : undefined,
      explicitPeriod: effectivePeriod,
    })
  )
    selectedInterviewTime = undefined;

  const next: BookingScheduleDraft | undefined =
    requestedDate || selectedInterviewTime || effectivePeriod
      ? {
          ...(requestedDate ? { requestedDate } : {}),
          ...(effectivePeriod ? { requestedPeriod: effectivePeriod } : {}),
          ...(selectedInterviewTime ? { selectedInterviewTime } : {}),
          sourceText: sourceText as string,
        }
      : previous;
  return replaceScheduleDraft(form, next);
}

function revalidateExistingScheduleDraft(
  draft: BookingScheduleDraft | undefined,
  liveSelectedTimes: ReadonlySet<string>,
  liveSlots: readonly LiveBookableInterviewSlot[],
): BookingScheduleDraft | undefined {
  if (!draft) return undefined;
  if (!draft.selectedInterviewTime || liveSelectedTimes.has(draft.selectedInterviewTime)) {
    return draft;
  }
  const ongoing = resolveOngoingDraftWindow(draft.selectedInterviewTime, liveSlots);
  if (
    ongoing?.interviewTime &&
    !selectedInterviewPeriodConflicts({
      time: ongoing.interviewTime,
      saved: draft.sourceText,
      slot: ongoing,
      explicitPeriod: draft.requestedPeriod,
    })
  ) {
    return { ...draft, selectedInterviewTime: ongoing.interviewTime };
  }
  const { selectedInterviewTime: _expired, ...remaining } = draft;
  return remaining.requestedDate || remaining.requestedPeriod ? remaining : undefined;
}

function replaceScheduleDraft(
  form: BookingCollectionForm,
  draft: BookingScheduleDraft | undefined,
): BookingCollectionForm {
  if (draft) return { ...form, scheduleDraft: draft };
  return withoutScheduleDraft(form);
}

function withoutScheduleDraft(form: BookingCollectionForm): BookingCollectionForm {
  if (!form.scheduleDraft) return form;
  const { scheduleDraft: _removed, ...rest } = form;
  return rest;
}

/**
 * 配置债记一行账（蓝图 §0：受阻 8 形态不建代码枚举，自由文本 note 即可）。
 * 同一 labelId 已有账则不重复记，避免每轮追加。
 */
export function recordConfigDebt(
  form: BookingCollectionForm,
  labelId: number,
  note: string,
): BookingCollectionForm {
  const existing = form.configDebts ?? [];
  if (existing.some((debt) => debt.labelId === labelId)) return form;
  return { ...form, configDebts: [...existing, { labelId, note }] };
}

/** 转人工。首个原因胜出——后续原因不覆盖，转人工的归因不该被后面的噪音改写。 */
export function escalate(form: BookingCollectionForm, reason: string): BookingCollectionForm {
  if (form.escalatedReason) return form;
  return { ...form, escalatedReason: reason };
}

/**
 * 疑似多人会话检测：本轮提案里**同时**出现与在案值不同的新姓名与新手机号。
 *
 * 单个身份字段变更不算——候选人纠正自己的错别字、换个号码都是正常的；成对更换才是
 * 中介替第二个人报名的形态。上层若已用原话手机号选中独立表单，就不会与在案身份冲突；
 * 未显式路由或路由错误时仍在这里转人工，禁止覆盖当前候选人。
 */
export function detectSuspectedMultiPerson(
  form: BookingCollectionForm,
  contract: readonly ContractFieldDef[],
  proposals: ReadonlyArray<{ labelId: number; value: string }>,
): boolean {
  const conflicting = new Set<IdentitySlotKey>();
  for (const proposal of proposals) {
    const field = contract.find((item) => item.labelId === proposal.labelId);
    const key = field?.systemField;
    if (key !== 'name' && key !== 'phone') continue;
    const slot = form.slots[proposal.labelId];
    if (slot?.state !== 'filled' || !slot.value) continue;
    const factField = IDENTITY_TO_FACT_FIELD[key];
    if (!candidateValuesEquivalent(factField, slot.value.value, proposal.value)) {
      conflicting.add(key);
    }
  }
  return conflicting.has('name') && conflicting.has('phone');
}

/** 表单是否已到终局（提交/转人工/不合格），调用方据此停手。 */
export function isTerminal(form: BookingCollectionForm): boolean {
  const verdict = verdictOf(form);
  return verdict === 'submitted' || verdict === 'escalated' || verdict === 'disqualified';
}

// ==================== 私有 ====================

const IDENTITY_TO_FACT_FIELD: Record<IdentitySlotKey, CandidateFactField> = {
  name: 'name',
  phone: 'phone',
  age: 'age',
  gender: 'gender',
};

function reject(
  form: BookingCollectionForm,
  reason: FieldValueRejectionReason,
  detail?: string,
): FieldValueProposalResult {
  return { form, outcome: 'rejected', reason, detail };
}

function withSlot(form: BookingCollectionForm, slot: FormSlot): BookingCollectionForm {
  return reconcileAskLimitEscalation(
    withoutRecap({
      ...form,
      slots: { ...form.slots, [slot.labelId]: { ...form.slots[slot.labelId], ...slot } },
    }),
  );
}

/** 任一槽位变更都使提交前复述快照失效，后续必须按新值重新复述并确认。 */
function withoutRecap(form: BookingCollectionForm): BookingCollectionForm {
  if (!form.lastRecap) return form;
  const { lastRecap: _lastRecap, ...rest } = form;
  return rest;
}

/** 可恢复（槽位级派生）人工原因的封闭前缀集；解析不出即视为不可恢复原因。 */
const RECOVERABLE_ESCALATION_PREFIXES = [
  ESCALATION_REASONS.askLimitExhausted,
  ESCALATION_REASONS.unparseableAnswer,
] as const;

function parseRecoverableEscalation(
  reason: string | undefined,
): { prefix: string; ids: number[] } | null {
  const prefix = RECOVERABLE_ESCALATION_PREFIXES.find((candidate) =>
    reason?.startsWith(`${candidate}:`),
  );
  if (!reason || !prefix) return null;
  const ids = reason
    .slice(reason.indexOf(':') + 1)
    .split(/[、,，\s]+/u)
    .map(Number)
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  return ids.length > 0 ? { prefix, ids: [...new Set(ids)] } : null;
}

/** 身份槽位的值本体是否逐字落在原话内（手机号忽略非数字字符）。 */
function valueContainedInSource(key: IdentitySlotKey, value: string, sourceText: string): boolean {
  if (key === 'phone') {
    const digits = normalizeNumericText(value).replace(/\D/gu, '');
    return (
      digits.length > 0 && normalizeNumericText(sourceText).replace(/\D/gu, '').includes(digits)
    );
  }
  return normalizedIncludes(sourceText, value);
}

/**
 * 值本体虽未逐字出现，但**确定性解析器能从这段原话独立复算出等价值**。
 *
 * 值锚定门的用途是反臆造（"模型编不出一段真实存在过的原话"，见 applyFieldValueProposal ①）。
 * 代码自己就能从候选人真话里算出同一个值时，臆造的可能性已被排除。旧实现的值锚定门
 * 只认逐字，于是「93年」→ 33 这种**正确换算**会被当成臆造拒收，候选人被反复追问。
 *
 * 只放宽"值是否落在原话内"这一条；出处门（sourceText 必须是候选人真话）与归属门
 * （姓名/手机号须本人给出）不受影响。
 */
function valueDerivableFromSource(
  key: IdentitySlotKey,
  value: string,
  sourceText: string,
): boolean {
  const factField = IDENTITY_TO_FACT_FIELD[key];
  const derived = deriveFieldValueFromQuote(factField, sourceText);
  return derived !== null && candidateValuesEquivalent(factField, derived, value);
}

/**
 * 模型提案与确定性 parser/adapter 的**已知冲突**。parser 返回 null 代表没有覆盖该表达，
 * 不是拒收理由；只有它明确产出另一个契约值时才否决。
 */
function findDeterministicConflict(
  field: ContractFieldDef,
  proposal: FieldValueProposal,
  sourceText: string,
  factField: CandidateFactField | null,
): string | null {
  if (proposal.producer !== 'model') return null;
  const candidateText = bareAnswerForConflictCheck(field, sourceText);
  if (!candidateText) return null;
  if (
    !proposal.agentQuestionQuote &&
    (REOPENABLE_WORK_TITLES.has(field.labelTitle.trim()) ||
      adapterFor(field) === proposeHealthCertificate) &&
    declarativeOptionSegments(candidateText).length === 0
  )
    return '候选人仅询问该意愿选项，尚未作答；请只核实这一栏，保留其余已填信息';
  if (field.labelTitle.includes('健康证') && isAmbiguousHealthCertificateAnswer(candidateText)) {
    return '候选人原话缺少“有/无”，无法唯一确定本地健康证状态；不得替候选人补字';
  }
  const adapterInput = { field, candidateText, answerBound: true };
  const derived = adapterFor(field)(adapterInput) ?? genericAdapter(adapterInput);
  if (!derived || deterministicValuesAgree(derived, proposal, factField)) return null;
  return `确定性 parser/adapter 从候选人原话得出「${derived.value}」，与模型提案「${proposal.value}」冲突`;
}

/** 确定性适配器能否从这段原话独立得出与提案等价的值（空引文门的放行判据）。 */
function adapterDerivesProposalValue(
  field: ContractFieldDef,
  proposal: FieldValueProposal,
  sourceText: string,
  factField: CandidateFactField | null,
): boolean {
  const candidateText = bareAnswerForConflictCheck(field, sourceText);
  if (!candidateText) return false;
  const adapterInput = { field, candidateText, answerBound: true };
  const derived = adapterFor(field)(adapterInput) ?? genericAdapter(adapterInput);
  return derived !== null && deterministicValuesAgree(derived, proposal, factField);
}

/**
 * 冲突门喂给适配器的文本要先剥掉**我们自己印上去的东西**。模型 quote 常是候选人整行
 * 模板回填：`有无本地健康证：（有本地有效健康证/无本地有效健康证，接受办理/…）有`——
 * 括号里是模板的选项枚举，不是候选人陈述。整行直接喂解析器，子句 latest-wins 会把
 * 回显的「无…不接受办理」读成原话，否决掉模型正确的「有」，候选人白答一次再被重问。
 *
 * 剥两样：① 回显的契约选项枚举（≥2 项且每项都是本字段 optionLabel，出现在任何位置）；
 * ② 本字段的「标签：」前缀，以及紧随其后的含 `/` 的括号组——模型转发模板时可能已把
 * 选项缩写成「（有/无，接受办理/不接受办理）」，对不上 optionLabel，只能按结构剥。
 * 剩下的才是候选人作答，按 answerBound 交给适配器。单项/无 `/` 的括号不动：
 * 「性别：（女）」里的括号是候选人自己写的。
 */
function bareAnswerForConflictCheck(field: ContractFieldDef, text: string): string {
  const labels = new Set(
    [...field.acceptedOptions, ...field.rejectedOptions].map((option) =>
      compactText(option.optionLabel),
    ),
  );
  let stripped = text.replace(/[（(]([^（）()]*)[）)]/gu, (whole, inner: string) => {
    const items = inner
      .split(/[/／|｜、]/u)
      .map(compactText)
      .filter(Boolean);
    return items.length >= 2 && items.every((item) => labels.has(item)) ? '' : whole;
  });
  const line = /^\s*([^：:\n]+?)\s*[：:]\s*([\s\S]*)$/u.exec(stripped);
  if (line && stripParenthetical(line[1]) === stripParenthetical(field.labelTitle)) {
    stripped = line[2].replace(/^\s*[（(][^（）()]*[/／|｜][^（）()]*[）)]/u, '');
  }
  return stripped.trim();
}

function compactText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, '');
}

function stripParenthetical(text: string): string {
  return compactText(text.replace(/[（(][^（）()]*[）)]/gu, ''));
}

function deterministicValuesAgree(
  derived: SlotProposal,
  proposal: FieldValueProposal,
  factField: CandidateFactField | null,
): boolean {
  if (factField) {
    // 提案已是规范形，adapter 产物按同一规范形比对，"122"（斤）与 61 不构成冲突。
    const derivedValue = canonicalizeCandidateFieldValue(factField, derived.value) ?? derived.value;
    return candidateValuesEquivalent(factField, derivedValue, proposal.value);
  }
  if (derived.optionCodes?.length || proposal.optionCodes?.length) {
    const left = [...(derived.optionCodes ?? [])].sort();
    const right = [...(proposal.optionCodes ?? [])].sort();
    // 通用 MULTIPLE_OPTION adapter 只会识别一个明确选项；它命中模型提案的
    // 子集时只是覆盖不完整，不是已知冲突。
    if (right.length > 1 && left.every((code) => right.includes(code))) return true;
    return left.length === right.length && left.every((code, index) => code === right[index]);
  }
  return derived.value.normalize('NFKC').trim() === proposal.value.normalize('NFKC').trim();
}

/** 提案里第一个不在契约选项集内的 optionCode；全部合法返回 null。 */
function firstUnknownOptionCode(
  field: ContractFieldDef,
  optionCodes: readonly string[] | undefined,
): string | null {
  if (!optionCodes?.length) return null;
  const known = new Set([
    ...field.acceptedOptions.map((option) => option.optionCode),
    ...field.rejectedOptions.map((option) => option.optionCode),
  ]);
  return optionCodes.find((code) => !known.has(code)) ?? null;
}

/**
 * 岗位字段答案词表门。模板与 recap 只负责显示已办结槽位，不在渲染层替候选人做
 * `false`→「否」一类语义转换；无法用实时契约答案形态表达的值必须在写入边界拒收。
 */
function validateContractValue(
  field: ContractFieldDef,
  value: string,
  optionCodes: readonly string[] | undefined,
): { reason: FieldValueRejectionReason; detail: string } | null {
  const normalizedValue = value.normalize('NFKC').trim();
  if (!normalizedValue || /^(?:true|false)$/iu.test(normalizedValue)) {
    return {
      reason: PROPOSAL_REJECTION_REASONS.valueNotInContractVocabulary,
      detail: `值「${normalizedValue}」不属于 labelId ${field.labelId} 的候选人答案词表`,
    };
  }

  if (field.fieldType === 'FILE') {
    return /^https?:\/\/\S+$/iu.test(normalizedValue)
      ? null
      : {
          reason: PROPOSAL_REJECTION_REASONS.invalidValueShape,
          detail: `labelId ${field.labelId} 的 FILE 值不是候选人附件 URL`,
        };
  }

  if (field.fieldType !== 'SINGLE_OPTION' && field.fieldType !== 'MULTIPLE_OPTION') return null;
  if (!optionCodes?.length) {
    return {
      reason: PROPOSAL_REJECTION_REASONS.valueNotInContractVocabulary,
      detail: `值「${normalizedValue}」无法适配 labelId ${field.labelId} 的契约选项`,
    };
  }

  const unknownCode = firstUnknownOptionCode(field, optionCodes);
  if (unknownCode !== null) {
    return {
      reason: PROPOSAL_REJECTION_REASONS.unknownOptionCode,
      detail: `optionCode ${unknownCode} 不在 labelId ${field.labelId} 的契约选项集内`,
    };
  }

  const optionByCode = new Map(
    [...field.acceptedOptions, ...field.rejectedOptions].map((option) => [
      option.optionCode,
      option.optionLabel.normalize('NFKC').trim(),
    ]),
  );
  const selectedLabels = optionCodes.map((code) => optionByCode.get(code) ?? '');
  const labelsAgree =
    field.fieldType === 'SINGLE_OPTION'
      ? selectedLabels.length === 1 && normalizedValue === selectedLabels[0]
      : selectedLabels.every((label) => label && normalizedIncludes(normalizedValue, label));
  return labelsAgree
    ? null
    : {
        reason: PROPOSAL_REJECTION_REASONS.valueNotInContractVocabulary,
        detail: `值「${normalizedValue}」与 labelId ${field.labelId} 的 optionCode 不一致`,
      };
}

/**
 * 先筛后收：命中 rejectedOptions（选项筛）或越出契约值域（值域筛）即不合格。
 * 返回不合格原因（账本用真实原因，委婉只在渲染层），合格返回 null。
 *
 * 判决零第二源：契约没带的判据 = 该岗没有这道筛，不读岗位数据补筛（0818 约定）。
 * 值域筛口径统一走 `detectAgeBoundary` 的弹性档——它判的是"数值 vs 区间"，与字段
 * 是年龄还是身高无关；弹性带（差一点点）不判不合格，交人来推进（漏斗优先）。
 */
function screenValue(
  field: ContractFieldDef,
  value: string,
  optionCodes: readonly string[] | undefined,
  gender: 'MALE' | 'FEMALE' | null,
): string | null {
  const rejected = field.rejectedOptions.find((option) =>
    optionCodes?.length
      ? optionCodes.includes(option.optionCode)
      : option.optionLabel.trim() !== '' && option.optionLabel.trim() === value.trim(),
  );
  if (rejected) {
    return `labelId ${field.labelId} 命中 rejectedOption「${rejected.optionLabel}」`;
  }

  const range = resolveValueRange(field.valueSpec, gender);
  if (range) {
    const numeric = parseLeadingNumber(value);
    const signal = detectAgeBoundary({ candidateAge: numeric, range });
    if (signal.severity === 'hard_reject') {
      // 只借 detectAgeBoundary 的数值判据（判数值 vs 区间，与字段语义无关），不借其
      // 措辞——它的 reason 写死「岁」，用在体重等字段上会把值复述成年龄。按字段名重新造句。
      const bound = signal.side === 'under_min' ? `下限 ${range.min}` : `上限 ${range.max}`;
      return `labelId ${field.labelId}「${field.labelTitle}」值域越界：实际 ${signal.candidateAge}，岗位${bound}`;
    }
  }
  return null;
}

/** 从"26岁""170cm""60 kg"这类带单位的值里取数值；取不出返回 null（= 不判值域）。 */
function parseLeadingNumber(value: string): number | null {
  const matched = /-?\d+(?:\.\d+)?/u.exec(value.normalize('NFKC'));
  if (!matched) return null;
  const numeric = Number(matched[0]);
  return Number.isFinite(numeric) ? Math.round(numeric) : null;
}

/** applyErrorList 单条错误 → 槽位 labelId；定位不到返回 null（D2：失配转人工，不静默）。 */
function resolveErrorLabelId(
  error: SubmissionError,
  contract: readonly ContractFieldDef[],
  slots: Readonly<Record<number, FormSlot>>,
): number | null {
  if (error.labelId !== undefined && slots[error.labelId]) return error.labelId;
  const field = error.field?.trim();
  if (!field) return null;
  const matched = contract.find((item) => item.labelTitle.trim() === field);
  return matched && slots[matched.labelId] ? matched.labelId : null;
}
