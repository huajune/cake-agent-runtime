import { INPUT_RISK_TYPE, type InputRiskType } from '@shared-types/guardrail.contract';
import { getHandoffReasonLabel } from '@enums/handoff-reason.enum';
import type { SystemOneNoulQuestion } from '@infra/typesafe/typesafe.types';
import type { GuardrailCatalogEntry } from '../../catalog.types';

interface InputRiskRule<Risk extends InputRiskType = InputRiskType> extends GuardrailCatalogEntry {
  id: Risk;
  riskType: Risk;
  riskLabel: string;
  summary: string;
}

function defineInputRiskRule<Risk extends InputRiskType>(
  riskType: Risk,
  {
    question,
    ...details
  }: { question: SystemOneNoulQuestion } & Pick<
    InputRiskRule,
    'summary' | 'description' | 'exogenousSignal' | 'residualRisk'
  >,
) {
  const catalog = {
    id: riskType,
    businessRule: 'HO-04',
    riskType,
    layer: 'input',
    stage: 'input_pre_agent',
    action: 'handoff',
    coverage: 'code',
    priority: 'P0',
    riskGoal: '高置信风险输入命中时静默短路 Agent，并产出暂停托管与人工接管告警意图。',
    source: 'agent/guardrail/input/handoff/jev-screen.service.ts',
    verification:
      'tests/agent/guardrail/input/input-rule-catalog.spec.ts + tests/agent/guardrail/input/handoff/jev-screen.service.spec.ts + tests/agent/guardrail/input/input-guard.service.spec.ts',
    owner: 'agent-input',
    status: 'active',
    riskLabel: getHandoffReasonLabel(riskType),
    ...details,
    entrypoint: 'SemanticRiskScreenService.screen',
  } as const satisfies InputRiskRule<Risk>;
  return { catalog, question };
}

/** 五类风险按同分时的优先顺序登记，每项同时定义 Jev 判据与人工介入说明。 */
export const INPUT_RISK_RULES = {
  [INPUT_RISK_TYPE.ABUSE]: defineInputRiskRule(INPUT_RISK_TYPE.ABUSE, {
    question: {
      type: 'noul',
      instructions: 'Does the candidate insult, curse at, or verbally attack the recruiter?',
      criteria: {
        true: 'Profanity, insults, curses or personal attacks aimed at the recruiter or company, including homophones, pinyin abbreviations and obfuscated spellings',
        false:
          'Normal questions or mild frustration; quoting someone else who insulted the candidate; words that are ordinary nouns, place names or kinship terms (e.g. 宝妈的, 他妈妈)',
      },
    },
    summary: '候选人出现明显辱骂或攻击性表达',
    description: '候选人以辱骂、诅咒或人身攻击指向招聘方时静默转人工。',
    exogenousSignal: '候选人本轮原话中攻击招聘方的表述，包括谐音、缩写和变体。',
    residualRisk: '投诉与辱骂同时出现时可能分错介入原因。',
  }),
  [INPUT_RISK_TYPE.COMPLAINT_RISK]: defineInputRiskRule(INPUT_RISK_TYPE.COMPLAINT_RISK, {
    question: {
      type: 'noul',
      instructions:
        'Does the candidate threaten to complain or report, or accuse the recruiter of fraud?',
      criteria: {
        true: 'States intent to file a complaint, report, expose publicly, call the police, go to labor arbitration, sue, contact media or regulators; or directly accuses the recruiter of being a scam or cheating',
        false:
          'Describes being cheated by someone else in the past; related job experience; place or job names containing these words; general impatience',
      },
    },
    summary: '候选人出现明确投诉、举报或欺骗风险表达',
    description: '候选人明确表示要投诉、举报、曝光或寻求监管介入，或直接指责招聘方欺骗时转人工。',
    exogenousSignal: '候选人本轮原话中针对招聘方的投诉意向或欺骗指控。',
    residualRisk: '单轮文本可能省略投诉对象，Agent 可结合上下文调用风险告警工具。',
  }),
  [INPUT_RISK_TYPE.INTERVIEW_RESULT_INQUIRY]: defineInputRiskRule(
    INPUT_RISK_TYPE.INTERVIEW_RESULT_INQUIRY,
    {
      question: {
        type: 'noul',
        instructions: 'Is the candidate asking about the result of their own job interview?',
        criteria: {
          true: 'Asks whether they passed, whether they were hired, when the result comes out, or why they failed',
          false:
            'Asks about interview process, requirements, location, time, or what to prepare after passing; mentions a "result" unrelated to the interview',
        },
      },
      summary:
        '候选人追问面试结果/是否通过，已静默暂停托管。面试结果播报与通过后的入职对接只能由真人完成：' +
        '请用同一账号自然接续，核实结果后再安排后续，不要提及 AI、机器人或转接。',
      description:
        '候选人追问面试结果、是否通过、录取通知或结果何时出时静默转人工——无论系统能否看到结果；' +
        '面试通过后的报到/入职安排一律不由 Agent 给出。',
      exogenousSignal: '候选人本轮询问自己的面试是否通过、录取结果何时出或为何未通过。',
      residualRisk:
        '只收结果追问形态；"通过后怎么入职"等流程询问交由 prompt 侧规则转人工；实际面试结果仍由人工查询与解释。',
    },
  ),
  [INPUT_RISK_TYPE.HUMAN_HANDOFF_REQUEST]: defineInputRiskRule(
    INPUT_RISK_TYPE.HUMAN_HANDOFF_REQUEST,
    {
      question: {
        type: 'noul',
        instructions:
          'Does the candidate explicitly ask for a real human or human agent to take over?',
        criteria: {
          true: 'Explicitly asks for a real person, human agent or staff member to take over or contact them',
          false:
            'Asks about customer-service job openings; mentions prior work as a customer-service agent; 人工 is just part of another word',
        },
      },
      summary:
        '候选人明确要求转人工，已静默暂停托管。候选人正在等待，请尽快用同一账号自然接续' +
        '（首句如"刚在忙，你说"），不要提及 AI、机器人或转接。',
      description: '候选人明确希望真人或工作人员接手时，直接触发静默人工接管。',
      exogenousSignal: '候选人本轮要求真人接手或主动联系自己的表述。',
      residualRisk: '请求可能依赖上文才能理解，Agent 可按同一原因静默转人工。',
    },
  ),
  [INPUT_RISK_TYPE.DISABILITY_DISCLOSURE]: defineInputRiskRule(
    INPUT_RISK_TYPE.DISABILITY_DISCLOSURE,
    {
      question: {
        type: 'noul',
        instructions:
          'Does the candidate disclose that they themselves have a disability, or ask whether disabled people can apply?',
        criteria: {
          true: 'The candidate states they personally are disabled (deaf, blind, mute, physically disabled, amputee, wheelchair user, etc.) or asks whether disabled people can apply',
          false:
            'Disability of a family member, partner or other person; disability-related work experience or profession; questions about accessibility facilities',
        },
      },
      summary:
        '候选人主动披露残障身份或询问残障者能否应聘，已静默暂停托管。合规敏感（残障就业受法律保护）：' +
        '请真人尽快用同一账号自然接续，按岗位实际情况人工判断与沟通；不要使用任何模板式拒绝话术，' +
        '不要提及 AI、机器人或转接。',
      description: '明确残障身份自述或资格询问命中后静默转人工，禁止自动拒绝、筛选或推断身份。',
      exogenousSignal: '候选人本轮明确披露本人残障，或询问残障者能否应聘。',
      residualRisk: '归属不清的自述与一般健康情况容易混淆。具体情况和岗位要求由真人接续沟通。',
    },
  ),
} as const satisfies {
  [Risk in InputRiskType]: { catalog: InputRiskRule<Risk>; question: SystemOneNoulQuestion };
};

const orderedRisks = Object.values(INPUT_RISK_RULES);
export const INPUT_RISK_RULE_ORDER = orderedRisks.map(({ catalog }) => catalog);
export const SEMANTIC_RISK_QUESTIONS = Object.fromEntries(
  orderedRisks.map(({ catalog, question }) => [catalog.riskType, question] as const),
);
