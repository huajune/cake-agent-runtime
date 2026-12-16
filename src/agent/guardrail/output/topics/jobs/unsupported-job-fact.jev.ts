import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { JobsFacts } from './topic';

export const rule = {
  catalogOrder: 19,
  policy: definePolicy({
    id: 'job_fact_without_provenance',
    businessRule: 'GP-04',
    ...jevExecution('jobs/unsupported-job-fact'),
    action: GUARDRAIL_ACTION.REPLAN,
    priority: GUARDRAIL_PRIORITY.P1,
    description:
      '本轮没有该岗位的查岗结果时，报出会话内（Agent 历史回复与会话记忆岗位摘要）从未出现过的岗位薪资/距离/班次数字。',
    riskGoal:
      '岗位量化事实必须有来源（本轮查岗结果、会话记忆里的岗位摘要或自己说过的话），杜绝凭空编门店薪资，' +
      '也不得照抄真人招聘经理消息里的薪资。',
    exogenousSignal: 'Jev 核对草稿与本轮工具、按岗位归属的会话事实和历史查询。',
    feedbackToGenerator:
      '上一版回复里的岗位薪资/距离/班次数字既不是本轮工具返回的，会话记忆和历史回复里也从未出现过。' +
      '删掉这些没有来源的数字，或本轮先调用 duliday_job_list 查实后再按工具结果介绍。',
  }),
  questions: {
    pay: noul(
      '草稿向候选人报出的具体岗位薪资数字，在同一岗位的工具或已知岗位事实中找不到出处吗？',
      {
        true: '招聘者作为岗位事实报出的薪资数字缺少该岗工具依据，他岗薪资和历史真人消息不能作证。',
        false: '候选人自己的期望、询问，或已核实的同岗位薪资。',
      },
    ),
    distance: noul('草稿是否给岗位报出了没有同岗位来源的距离数字？', {
      true: '陈述具体岗位距离，但工具、已知岗位事实、可信的历史招聘经理消息均未提供。',
      false:
        '说明查岗范围（queriedRadiusKm 为已查半径，不能证明某门店距离）、询问可接受的通勤，或距离有同岗位来源。',
    }),
    shift: noul('草稿是否给岗位报出了没有同岗位来源的班次时间或工时数字？', {
      true: '陈述具体岗位的排班数字，工具、已知岗位事实、可信的历史招聘经理消息均未提供。',
      false: '候选人自己的可排班时间、意愿问句，或有同岗位依据。',
    }),
  },
  applies: ({ historyAvailable }: JobsFacts) => historyAvailable === true,
};
