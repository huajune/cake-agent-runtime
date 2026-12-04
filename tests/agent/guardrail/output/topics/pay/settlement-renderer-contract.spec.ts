import { evidenceFor } from '../../../../../helpers/semantic-output.fixture';
import { formatJobsToMarkdown } from '@tools/job-list/render.util';

describe('settlement renderer ↔ Jev evidence contract', () => {
  it('parses formal and supplemental settlement truth from the real job renderer', () => {
    const markdown = formatJobsToMarkdown(
      [
        {
          basicInfo: {
            jobId: 439472,
            brandName: '奥乐齐',
            jobName: '理货员',
            laborForm: '兼职',
            storeInfo: { storeName: '测试路店', storeCityName: '上海' },
          },
          jobSalary: {
            salaryScenarioList: [
              {
                salaryType: '正式',
                salaryPeriod: '日结算',
                payday: '当日结',
                basicSalary: { basicSalary: 20, basicSalaryUnit: '元/时' },
              },
              {
                salaryType: '培训期',
                salaryPeriod: '月结算',
                payday: '次月10号',
                basicSalary: { basicSalary: 18, basicSalaryUnit: '元/时' },
              },
            ],
          },
        },
      ],
      1,
      1,
      20,
      {
        includeBasicInfo: true,
        includeJobSalary: true,
        includeWelfare: false,
        includeHiringRequirement: false,
        includeWorkTime: false,
        includeInterviewProcess: false,
      },
    );

    expect(markdown).toContain('#### 薪资方案 1（正式）');
    expect(markdown).toContain('#### 薪资方案 2（培训期）');

    const toolCalls = [
      {
        toolName: 'duliday_job_list',
        args: { jobIdList: [439472] },
        status: 'ok' as const,
        result: { markdown },
      },
    ];

    const evidence = evidenceFor('settlement_cycle_mismatch', toolCalls);
    const projected = JSON.stringify(evidence?.toolCalls);
    expect(projected).toContain('薪资方案 1（正式）');
    expect(projected).toContain('日结算');
    expect(projected).toContain('薪资方案 2（培训期）');
    expect(projected).toContain('月结算');
  });
});
