import { asRecord, asRecordArray } from '@infra/utils/object.util';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { fields, type EvidenceContext } from '../../jev/redact-evidence';

const JOB_FIELDS = [
  'jobId',
  'jobName',
  'brandName',
  'storeName',
  'laborForm',
  'salaryPeriod',
  'salaryDesc',
  'settlementSummary',
  'shiftSummary',
  'interviewTimeRanges',
  'distanceKm',
];

export function knownJobs({ input, clean }: EvidenceContext) {
  return [...(input.turnJobs ?? []), ...(input.sessionJobs ?? [])].map((job) =>
    fields(job, JOB_FIELDS, clean),
  );
}
export function projectJobCall(call: AgentToolCall, clean: (text: string) => string) {
  const result = asRecord(call.result);
  const brand = asRecord(asRecord(result?.queryMeta)?.brand);
  const raw = asRecord(result?.rawData);
  const jobs = [
    ...asRecordArray(raw?.jobs),
    ...asRecordArray(raw?.result),
    ...asRecordArray(result?.rawData),
    ...(raw ? [raw] : []),
  ]
    .map((job) => {
      const basic = asRecord(job.basicInfo);
      const salaries = asRecordArray(asRecord(job.jobSalary)?.salaryScenarioList).map((salary) => ({
        ...fields(salary, ['salaryType', 'salaryPeriod', 'payday'], clean),
        ...fields(salary.basicSalary, ['basicSalary', 'basicSalaryUnit'], clean),
        ...fields(
          salary.comprehensiveSalary,
          ['minComprehensiveSalary', 'maxComprehensiveSalary', 'comprehensiveSalaryUnit'],
          clean,
        ),
      }));
      return {
        ...fields(job, JOB_FIELDS, clean),
        ...fields(basic, JOB_FIELDS, clean),
        ...fields(basic?.storeInfo, ['storeName'], clean),
        ...(salaries.length ? { salaries } : {}),
      };
    })
    .filter((job) => Object.keys(job).length);
  const shiftLines = asRecordArray(result?.shiftLines).map((line) =>
    fields(line, ['jobId', 'shiftLine'], clean),
  );
  const jobRows =
    typeof result?.markdown === 'string'
      ? result.markdown
          .split('\n')
          .filter((line) =>
            /^#{2,4} |^> [^，,]*[，,]\s*薪资|^[-*] \*\*(?:结算周期|基础薪资|综合薪资|薪资|班次|时薪|距离)/u.test(
              line,
            ),
          )
          .map(clean)
      : [];
  return {
    toolName: call.toolName,
    status: call.status,
    ...fields(call.args, ['jobId'], clean),
    ...fields(result, ['success', 'errorType', 'resultCount'], clean),
    ...(brand
      ? {
          brand: {
            ...fields(brand, ['filterMode', 'appliedCanonicalNames'], clean),
            fuzzySuggestions: asRecordArray(brand.fuzzySuggestions).map((s) =>
              fields(s, ['brandName', 'score'], clean),
            ),
          },
        }
      : {}),
    ...(jobs.length ? { jobs } : {}),
    ...(jobRows.length ? { jobRows } : {}),
    ...(shiftLines.length ? { shiftLines } : {}),
  };
}
