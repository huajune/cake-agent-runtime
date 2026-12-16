import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, findingFromPolicy } from '../policy';
import type { OutputGuardContext } from '../../types';

import type { RuleContradiction } from '../../types';

const META_NARRATION_WRAPPED_PATTERN = /^[（(][^（()）]*[）)]$/;
/**
 * 无括号第三人称自指旁白（observe 哨兵，2026-10-19 BadCase 复核 [12]）：拆封/修复产物形如
 * 「候选人回复"好"是纯确认词，上轮已完成预约成功回执，本轮无新诉求，应沉默收尾」——以第三人称
 * 谈论候选人、复述场景枚举或宣布应沉默，整条没有一个第二人称。二审只认括号包裹形态，这类
 * 产物此前直接放行。
 *
 * 口径：封闭自指词形 + 整条无「你/您」；不做括号要求。先落档量化精确率，累计判例再议升档。
 */
const UNWRAPPED_META_NARRATION_PATTERN =
  /候选人(?:回复|回应|回答|表示|提出|本轮|的消息|已经?确认|是纯确认)|本轮(?:无|没有)新(?:诉求|问题|线索|信息)|应(?:保持|该)?(?:沉默|静默)|(?:沉默|静默)收尾|符合[^。！？\n]{0,12}场景|confirmation_closure|human_takeover|already_answered|无需(?:再)?回复|不需要(?:再)?回复/u;
const SECOND_PERSON_PATTERN = /你|您/u;

export function detectUnwrappedMetaNarration(
  content: string,
): RuleContradiction<typeof policy.id> | null {
  const text = content?.trim() ?? '';
  if (!text) return null;
  if (META_NARRATION_WRAPPED_PATTERN.test(text)) return null; // 括号形态归 meta_narration_reply
  if (SECOND_PERSON_PATTERN.test(text)) return null;
  if (!UNWRAPPED_META_NARRATION_PATTERN.test(text)) return null;
  return findingFromPolicy(
    policy,
    '整条回复以第三人称谈论候选人/复述沉默场景且没有任何第二人称，疑似内心独白或拆封产物外发（observe 哨兵）',
  );
}

const policy = definePolicy({
  id: 'meta_narration_unwrapped',
  businessRule: null,
  mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
  source: 'agent/guardrail/output/topics/reply/unwrapped-meta-narration.local.ts',
  entrypoint: 'rule',
  // 2026-10-19 复核 [12]（trace …_1791860105040）：信封拆封把 thought「候选人回复"好"是纯确认词…应沉默收尾」
  // 当正文投递，二审只认括号形态放行。按发牌纪律 observe 入场先量化精确率，累计判例再议升档。
  action: GUARDRAIL_ACTION.OBSERVE,
  priority: GUARDRAIL_PRIORITY.P1,
  description: '整条回复以第三人称谈论候选人/复述沉默场景且没有任何第二人称，疑似内心独白外发。',
  riskGoal: '量化拆封/修复产物中无括号旁白的真阳性率，为升档 repair 提供判例。',
  exogenousSignal:
    '封闭自指词形（候选人回复/本轮无新诉求/应沉默/符合…场景/confirmation_closure）+ 整条无「你/您」。',
  residualRisk: '只落档不拦截；带第二人称的混排旁白与不在词形内的说法不判。',
  verification: 'tests/agent/guardrail/output/output-findings.spec.ts',
});

export const rule = {
  catalogOrder: 3,
  policy,
  detect(_input: OutputGuardContext, text: string) {
    return detectUnwrappedMetaNarration(text);
  },
};
