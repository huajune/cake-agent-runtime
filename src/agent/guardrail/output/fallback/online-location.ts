// business-rules: IB-06
import { parseInterviewMethod, requiresStoreVisit } from '@sponge/interview-method';
import { asRecord } from '@infra/utils/object.util';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';

const INTERVIEW_LOCATION_CLAIM_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  {
    kind: '已发面试定位',
    pattern: /面试(?:的)?(?:定位|位置|地址)[^。！？\n]{0,10}(?:发|给)(?:你|您)/u,
  },
  {
    kind: '指引导航到店',
    pattern: /(?:点开|打开)[^。！？\n]{0,8}(?:就能|可以)?[^。！？\n]{0,6}导航/u,
  },
  {
    kind: '指引到店面试',
    pattern: /(?:直接)?(?:去|到)(?:门)?店(?:里|内|前台)?[^。！？\n]{0,6}(?:面试|报到)/u,
  },
  {
    kind: '到店走位提示',
    pattern: /(?:门)?店(?:在|位于)[^。！？\n]{0,12}(?:层|楼|号)[^。！？\n]{0,8}别走错/u,
  },
  { kind: '面试当天到店', pattern: /面试当天[^。！？\n]{0,10}(?:到|去)(?:门)?店/u },
];

const NEGATED_STORE_VISIT_PREFIX = /(?:不用|不需要|不必|无需|不能|不要|别)(?:直接)?$/u;
const NEXT_ROUND_NOTICE_CONDITION =
  /(?:通过(?:之)?后|二面|复试|下一轮)[^。！？；;\n]{0,12}通知(?:[，,后你您安排再才]{0,4})?$/u;
const IMMEDIATE_OR_WAIVED_VISIT = /(?:(?:不用|不必|无需|不)等通知|还没|未|先|现在|直接)$/u;

/** 仅豁免明确否定到店（不用到店）或明确限定为下一轮等通知后再到店的当前这一处命中。 */
function isQualifiedStoreVisit(clause: string, previous: string, match: RegExpMatchArray): boolean {
  const arrival = /(?:去|到)(?:门)?店/u.exec(match[0]);
  if (!arrival) return false;
  const prefix = clause.slice(0, (match.index ?? 0) + arrival.index);
  if (NEGATED_STORE_VISIT_PREFIX.test(prefix)) return true;
  if (IMMEDIATE_OR_WAIVED_VISIT.test(prefix)) return false;
  const condition = previous ? `${previous}，${prefix}` : prefix;
  return (
    !/(?:不用|不必|无需|不)等通知|通知(?:还没|尚未|未)/u.test(condition) &&
    NEXT_ROUND_NOTICE_CONDITION.test(condition)
  );
}

/**
 * 检出「线上面试 + 到店/面试定位声称」。
 *
 * 触发条件：
 * 1. 本轮调过 `send_store_location` 且拿到结果；
 * 2. 该结果表明本次面试**无需到店**（`locationNotRequired=true`，或 `interviewMethod`
 *    是线下面试以外的枚举值）；
 * 3. `destination` 不是 `store`（候选人问工作地点时发门店定位是正确行为）；
 * 4. 回复出现到店或面试定位声称。
 */
export function onlineInterviewLocation(
  replyText: string,
  toolCalls: readonly AgentToolCall[],
): boolean {
  if (!replyText) return false;

  const call = [...toolCalls]
    .reverse()
    .find(
      (item) => item?.toolName === 'send_store_location' && item.status !== 'error' && item.result,
    );
  const result = asRecord(call?.result);
  if (!result) return false;

  // 候选人问的是工作地点，不是面试地点——发门店定位本身正确，不在本规则射程内。
  if (result.destination === 'store') return false;

  const interviewMethod = parseInterviewMethod(result.interviewMethod);
  if (requiresStoreVisit(interviewMethod)) return false;

  // 枚举外的方式串（如"线上初筛后线下复试"）不判线上，只认工具明说的 locationNotRequired。
  const noVisitNeeded = result.locationNotRequired === true || interviewMethod !== null;
  if (!noVisitNeeded) return false;

  for (const { kind, pattern } of INTERVIEW_LOCATION_CLAIM_PATTERNS) {
    const isStoreVisit = kind === '指引到店面试' || kind === '面试当天到店';
    const violation = isStoreVisit
      ? replyText.split(/[。！？；;\n]/u).some((sentence) =>
          [...sentence.matchAll(new RegExp(pattern, 'gu'))].some((match) => {
            const matchStart = match.index ?? 0;
            const parts = sentence.slice(0, matchStart).split(/[，,]/u);
            const currentPrefix = parts.at(-1) ?? '';
            const previousClause = parts.length >= 2 ? (parts.at(-2) ?? '') : '';
            const clauseStart = matchStart - currentPrefix.length;
            const localMatch = Object.assign([...match], {
              index: matchStart - clauseStart,
              input: sentence.slice(clauseStart),
            }) as RegExpMatchArray;
            return !isQualifiedStoreVisit(sentence.slice(clauseStart), previousClause, localMatch);
          }),
        )
      : pattern.test(replyText);
    if (violation) return true;
  }
  return false;
}
