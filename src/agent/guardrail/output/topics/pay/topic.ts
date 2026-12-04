import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as settlementCycle } from './settlement-cycle.jev';
import { rule as partTimeSalary } from './part-time-salary.jev';
import { rule as insurancePolicyClaims } from './insurance-policy-claims.local';
import { knownJobs, projectJobCall } from '../jobs/job-evidence';

function evidence(ctx: EvidenceContext) {
  const { input, calls, clean, replyText } = ctx;
  const toolCalls = calls
    .filter((c) => c.toolName === 'duliday_job_list')
    .map((c) => projectJobCall(c, clean));
  const jobs = knownJobs(ctx);
  const hasJobFacts = toolCalls.length > 0 || jobs.length > 0;
  return {
    facts: { hasJobFacts },
    state: {
      replyText,
      userMessage: input.userMessage && clean(input.userMessage),
      toolCalls,
      jobs,
    },
  };
}
export type PayFacts = ReturnType<typeof evidence>['facts'];

export const topic = defineTopic({
  evidence,
  rules: [settlementCycle, partTimeSalary],
  local: [insurancePolicyClaims],
});
