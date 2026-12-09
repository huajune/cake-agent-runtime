// business-rules: IB-06
import { parseInterviewMethod, requiresStoreVisit } from '@sponge/interview-method';
import { asRecord } from '@infra/utils/object.util';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';

const locationClaims = [
  {
    pattern: /面试(?:的)?(?:定位|位置|地址).{0,10}?(?:发(?:给)?|给)[你您]/gu,
    action: /发(?:给)?[你您]|给[你您]/u,
  },
  {
    pattern: /(?:点开|打开).{0,14}?导航/gu,
    action: /(?:点开|打开)/u,
  },
  {
    pattern: /(?:直接)?(?:去|到)(?:门)?店(?:里|内|前台)?.{0,6}?(?:面试|报到)/gu,
    action: /(?:去|到)(?:门)?店/u,
  },
  {
    pattern: /(?:门)?店(?:在|位于).{0,12}?(?:层|楼|号).{0,8}?别走错/gu,
    action: /(?:门)?店(?:在|位于)/u,
  },
  { pattern: /面试当天.{0,10}?(?:到|去)(?:门)?店/gu, action: /(?:到|去)(?:门)?店/u },
];

const negatedAction =
  /(?:不用|不需要|不必|无需|不能|不要|不会|没有|没|别|不)(?:再|另外|单独|特意|直接)*(?:(?:把|将)(?:本轮|这次)?面试的?(?:定位|位置|地址))?$/u;
const NEXT_ROUND_NOTICE_CONDITION =
  /(?:通过(?:之)?后|二面|复试|下一轮)[^。！？；;\n]{0,12}通知(?:[，,后你您安排再才]{0,4})?$/u;
const IMMEDIATE_OR_WAIVED_VISIT = /(?:(?:不用|不必|无需|不)等通知|还没|未|先|现在|直接)$/u;

/** 否定与下一轮条件只作用于本分句里的发送、导航或到店动作。 */
function qualifiedAction(prefix: string, previous: string): boolean {
  if (negatedAction.test(prefix)) return true;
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

  return replyText.split(/[。！？!?；;\n]/u).some((sentence) => {
    const clauses = sentence.split(/[，,]/u);
    return clauses.some((clause, index) =>
      locationClaims.some(({ pattern, action }) =>
        [...clause.matchAll(pattern)].some((match) => {
          const start = (match.index ?? 0) + (action.exec(match[0])?.index ?? 0);
          return (
            !qualifiedAction(clause.slice(0, start), clauses[index - 1] ?? '') &&
            !/(?:不用|不必|无需|不能|不要)导航/u.test(match[0])
          );
        }),
      ),
    );
  });
}
