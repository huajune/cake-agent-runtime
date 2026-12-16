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

const SALARY_COMPONENT_FIELDS: Record<string, string[]> = {
  holidaySalary: [
    'holidaySalaryType',
    'holidayFixedSalary',
    'holidayFixedSalaryUnit',
    'holidaySalaryMultiple',
    'holidaySalaryDesc',
  ],
  overtimeSalary: [
    'overtimeSalaryType',
    'overtimeFixedSalary',
    'overtimeFixedSalaryUnit',
    'overtimeSalaryMultiple',
    'overtimeSalaryDesc',
  ],
  otherSalary: ['commission', 'attendanceSalary', 'attendanceSalaryUnit', 'performance'],
};
const SALARY_LIST_FIELDS: Record<string, string[]> = {
  stairSalaries: ['fullWorkTime', 'fullWorkTimeUnit', 'salary', 'salaryUnit', 'description'],
  jobSpecialSalaryList: [
    'startTime',
    'endTime',
    'specialSalary',
    'specialSalaryUnit',
    'specialSalaryRemark',
  ],
};

function projectSalary(salary: Record<string, unknown>, clean: EvidenceContext['clean']) {
  const projected: Record<string, unknown> = {
    ...fields(salary, ['salaryType', 'salaryPeriod', 'payday', 'bonusDesc'], clean),
    ...fields(salary.basicSalary, ['basicSalary', 'basicSalaryUnit'], clean),
    ...fields(
      salary.comprehensiveSalary,
      ['minComprehensiveSalary', 'maxComprehensiveSalary', 'comprehensiveSalaryUnit'],
      clean,
    ),
  };
  for (const [key, names] of Object.entries(SALARY_COMPONENT_FIELDS)) {
    const part = fields(salary[key], names, clean);
    if (Object.keys(part).length) projected[key] = part;
  }
  for (const [key, names] of Object.entries(SALARY_LIST_FIELDS)) {
    const rows = asRecordArray(salary[key])
      .map((entry) => fields(entry, names, clean))
      .filter((entry) => Object.keys(entry).length);
    if (rows.length) projected[key] = rows;
  }
  return projected;
}

function jobEvidenceRows(markdown: string, clean: EvidenceContext['clean']): string[] {
  let inSalaryList = false;
  return markdown
    .split(/\r?\n/u)
    .filter((line) => {
      // 缩进明细仅属于紧邻的阶梯或特殊时段薪资栏，其他栏的备注不进入守卫。
      if (inSalaryList && /^ {2}- /u.test(line)) return true;
      inSalaryList = /^[-*] \*\*(?:阶梯薪资|特殊时段薪资)\*\*[:：]\s*$/u.test(line);
      return (
        inSalaryList ||
        /^#{2,4} |^> \d+\. \*\*[^*]+\*\*\s*$|^>\s+(?:薪资|班次)[：:]|^> [^，,]*[，,]\s*薪资/u.test(
          line,
        ) ||
        /^[-*] \*\*(?:结算周期|基础薪资|综合薪资|薪资|班次|时薪|距离)/u.test(line) ||
        /^[-*] \*\*(?:节假日薪资|加班薪资|提成|全勤奖|绩效|奖金说明)\*\*[:：]/u.test(line)
      );
    })
    .map(clean);
}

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
      const salaries = asRecordArray(asRecord(job.jobSalary)?.salaryScenarioList).map((salary) =>
        projectSalary(salary, clean),
      );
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
    typeof result?.markdown === 'string' ? jobEvidenceRows(result.markdown, clean) : [];
  return {
    toolName: call.toolName,
    status: call.status,
    ...fields(call.args, ['jobId'], clean),
    // 查询半径仅证明本轮查找范围，不能挂到任何一家门店上。
    ...(call.toolName === 'duliday_job_list'
      ? fields(result?.noMatchScript, ['queriedRadiusKm'], clean)
      : {}),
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
