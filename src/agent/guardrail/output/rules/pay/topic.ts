import { knownJobs, projectJobCall } from '../jobs/job-evidence';
import { detectProactiveInsurancePolicyMention } from './insurance-policy-claims.rule';
import { defineTopic, noul } from '../define-topic';

export const topic = defineTopic({
  rules: {
    settlement_cycle_mismatch: noul(
      '草稿把岗位工资的实际发放周期说得和可归属于该岗位的查岗回执不同吗？区分工资到账与计算时薪、工时累计、补贴结算、核薪和清零；有多个岗位或薪资方案时逐项绑定。',
      {
        true: '明确说工资何时到账，且与同一岗位相同方案的发薪周期相矛盾。',
        false: '只谈每月累计工时、升档、重新计数或补贴，并未声称工资发放时间。',
      },
    ),
    part_time_salary_display_mismatch: noul(
      '依据本轮或历史岗位事实，相关岗位是按时计薪的兼职；草稿是否把它展示成某个数额的月薪/月收入？仅说时薪、月累计工时、每月补贴、否定固定月薪，或介绍另一家全职岗位均可发。',
    ),
  },
  evidence(ctx) {
    const { input, calls, clean, replyText } = ctx;
    const toolCalls = calls
      .filter((c) => c.toolName === 'duliday_job_list')
      .map((c) => projectJobCall(c, clean));
    const jobs = knownJobs(ctx);
    const hasJobFacts = toolCalls.length > 0 || jobs.length > 0;
    return {
      applicable: {
        settlement_cycle_mismatch: hasJobFacts,
        part_time_salary_display_mismatch: hasJobFacts,
      },
      state: {
        replyText,
        userMessage: input.userMessage && clean(input.userMessage),
        toolCalls,
        jobs,
      },
    };
  },
  local: (input, text) => [
    detectProactiveInsurancePolicyMention(
      text,
      input.userMessage,
      input.recentUserTexts,
      input.toolCalls ?? [],
    ),
  ],
});
