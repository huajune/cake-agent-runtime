import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as ignoredBrandAlias } from './ignored-brand-alias.jev';
import { rule as requestedBrandMismatch } from './requested-brand-mismatch.jev';
import { rule as jobQueryWithoutQuery } from './job-query-without-query.jev';
import { rule as unsupportedJobFact } from './unsupported-job-fact.jev';
import { rule as storeStatusSpeculation } from './store-status-speculation.local';
import { rule as studentAcceptance } from './student-acceptance.local';
import { extractPositiveQueryTerms } from '@tools/shared/job-list-query-signature';
import { knownJobs, projectJobCall } from './job-evidence';

function evidence(ctx: EvidenceContext) {
  const { calls, clean, input, replyText } = ctx;
  const queryTools = ['duliday_job_list', 'duliday_interview_precheck', 'geocode'];
  const hasJobList = calls.some((c) => c.toolName === 'duliday_job_list');
  const query = input.previousJobQuery;
  return {
    facts: {
      hasJobList,
      hasQueryTool: calls.some((c) => queryTools.includes(c.toolName)),
      historyAvailable: input.historyAvailable,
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
}
export type JobsFacts = ReturnType<typeof evidence>['facts'];

export const topic = defineTopic({
  evidence,
  rules: [ignoredBrandAlias, requestedBrandMismatch, jobQueryWithoutQuery, unsupportedJobFact],
  local: [storeStatusSpeculation, studentAcceptance],
});
