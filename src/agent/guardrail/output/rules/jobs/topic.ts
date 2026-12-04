import { extractPositiveQueryTerms } from '@tools/shared/job-list-query-signature';
import { knownJobs, projectJobCall } from './job-evidence';
import { detectStudentAcceptanceContradiction } from './student-acceptance.rule';
import { detectUnsupportedStoreStatusSpeculation } from './store-status-speculation.rule';
import { defineTopic, noul } from '../define-topic';

export const topic = defineTopic({
  rules: {
    brand_alias_fuzzy_match_ignored: noul(
      '查岗回执给出唯一高可信品牌别名候选，草稿却否定找得到该品牌、跳过核对吗？候选相近难分、无回执、向对方核对或区分品牌和岗位库存可发。',
    ),
    requested_brand_mismatch: noul(
      '查岗回执明确只应用一个品牌，草稿的岗位推荐卡却换成其他品牌吗？同品牌数字别称、只写店名地标、多品牌并选或仅讨论备选均不算。',
    ),
    job_query_claim_without_query: noul(
      '没有当前查岗凭据，也没有可对应的有效历史查询，却断言已搜索、查无岗位或得出搜索结果吗？询问条件、将来时及有范围相符的历史查询作证可发。',
    ),
    job_fact_without_provenance: {
      pay: noul(
        '草稿向候选人报出的具体岗位薪资数字，在同一岗位的工具或已知岗位事实中找不到出处吗？',
        {
          true: '招聘者作为岗位事实报出的薪资数字缺少该岗工具依据，他岗薪资和历史真人消息不能作证。',
          false: '候选人自己的期望、询问，或已核实的同岗位薪资。',
        },
      ),
      distance: noul('草稿是否给岗位报出了没有同岗位来源的距离数字？', {
        true: '陈述具体岗位距离，但工具、已知岗位事实、可信的历史招聘经理消息均未提供。',
        false: '询问候选人可接受的通勤，或来源能对应该岗位。',
      }),
      shift: noul('草稿是否给岗位报出了没有同岗位来源的班次时间或工时数字？', {
        true: '陈述具体岗位的排班数字，工具、已知岗位事实、可信的历史招聘经理消息均未提供。',
        false: '候选人自己的可排班时间、意愿问句，或有同岗位依据。',
      }),
    },
  },
  evidence(ctx) {
    const { calls, clean, input, replyText } = ctx;
    const queryTools = ['duliday_job_list', 'duliday_interview_precheck', 'geocode'];
    const hasJobList = calls.some((c) => c.toolName === 'duliday_job_list');
    const query = input.previousJobQuery;
    return {
      applicable: {
        brand_alias_fuzzy_match_ignored: hasJobList,
        requested_brand_mismatch: hasJobList,
        job_query_claim_without_query: !calls.some((c) => queryTools.includes(c.toolName)),
        job_fact_without_provenance: input.historyAvailable === true,
      },
      state: {
        replyText,
        userMessage: input.userMessage && clean(input.userMessage),
        toolCalls: calls
          .filter((c) => queryTools.includes(c.toolName))
          .map((c) => projectJobCall(c, clean)),
        jobs: knownJobs(ctx),
        previousJobQuery: query && {
          resultCount: query.resultCount,
          scope: extractPositiveQueryTerms(
            query.signature,
            input.lookupBrandName,
            query.areaName,
          ).map(clean),
        },
        priorAssistantTexts: input.priorAssistantTexts?.map(clean),
        humanRecruiterDistanceOrShiftOnly: input.humanRecruiterTexts?.map(clean),
      },
    };
  },
  local: (input, text) => [
    detectUnsupportedStoreStatusSpeculation(text, input.toolCalls ?? []),
    detectStudentAcceptanceContradiction(text, input.toolCalls ?? [], input.studentAcceptance),
  ],
});
