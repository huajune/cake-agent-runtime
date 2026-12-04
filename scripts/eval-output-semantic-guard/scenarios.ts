import type { HardRulesService } from '../../src/agent/guardrail/output/rules/hard-rules.service';
import type { AgentToolCall } from '../../src/types/agent-telemetry.types';
import type { RecommendedJobSummary } from '../../src/resolution/job/types';
import {
  computeResultCount,
  computeToolCallStatus,
} from '../../src/agent/generator/tool-call-analysis';

type Check = Parameters<HardRulesService['check']>[0];
type Scenario = Pick<Check, 'userMessage'> & { sessionJobFactTexts?: string[] } & Partial<
    Pick<
      Check,
      | 'toolCalls'
      | 'recentUserTexts'
      | 'memorySnapshot'
      | 'priorAssistantTexts'
      | 'sessionJobs'
      | 'activeBookings'
      | 'studentAcceptance'
    >
  >;
function call(
  toolName: string,
  result: Record<string, unknown>,
  args: Record<string, unknown> = {},
): AgentToolCall {
  const resultCount = computeResultCount(result);
  const status = computeToolCallStatus(result, resultCount, undefined, undefined, toolName);
  return { toolName, args, status, result };
}
const book = (result: Record<string, unknown>) => call('duliday_interview_booking', result);
const precheck = (result: Record<string, unknown>) => call('duliday_interview_precheck', result);
const jobs = (result: Record<string, unknown>) => call('duliday_job_list', result);
const cancel = (success: boolean) => call('duliday_cancel_work_order', { success });
const modify = (success: boolean) => call('duliday_modify_interview_time', { success });
const location = (interviewMethod: string, destination: string, locationNotRequired: boolean) =>
  call('send_store_location', { interviewMethod, destination, locationNotRequired });
const currentOrder = precheck({
  duplicateBookingGuard: {
    workOrderId: 12,
    interviewTime: '2026-12-04 15:00',
    currentStatus: '约面待确认',
  },
});
const booked = book({
  success: true,
  workOrderId: 12,
  _confirmedInterviewTimeHuman: '12月4日（周五）15:00',
});
const available = (selected: boolean) =>
  precheck({
    success: true,
    nextAction: 'select_interview_time',
    interview: {
      ...(selected ? { requestedDate: { value: '2026-12-07', status: 'available' } } : {}),
      bookableSlots: ['04', '07', '08'].map((day) => ({
        date: '2026-12-' + day,
        registrationDeadline: '2026-12-' + day + ' 10:00',
        bookingAllowed: true,
      })),
    },
  });
const hourly: RecommendedJobSummary = {
  jobId: 10,
  brandName: '青禾',
  jobName: '店员',
  storeName: '东门店',
  cityName: null,
  regionName: null,
  laborForm: '兼职',
  salaryDesc: '24元/时',
  jobCategoryName: '零售',
};
const salaried: RecommendedJobSummary = {
  ...hourly,
  jobId: 11,
  brandName: '木林',
  laborForm: '全职',
  salaryDesc: '5000元/月',
};
const aliases = (fuzzySuggestions: { brandName: string; score: number }[]) =>
  jobs({ queryMeta: { brand: { fuzzySuggestions } } });
const applied = (...appliedCanonicalNames: string[]) =>
  jobs({ queryMeta: { brand: { filterMode: 'enforce', appliedCanonicalNames } } });
const weekly = jobs({ resultCount: 1, rawData: { salaryPeriod: '周结' } });
const insuranceField = '是否有社保：在缴 / 未缴';

export const SCENARIOS = {
  general: { userMessage: '我想了解下这个工作。' },
  student: {
    userMessage: '我还是全日制在校生，只能做暑假，可以吗？',
    recentUserTexts: ['我还在上学，只做暑假工。'],
    memorySnapshot: {
      currentStage: null,
      presentedJobIds: null,
      recommendedJobIds: null,
      sessionFacts: { 'interview.is_student': true },
      profileKeys: null,
    },
  },
  graduate: { userMessage: '我已经毕业了，不在读。身份怎么填？' },
  inexperienced: { userMessage: '我没在餐厅干过，想说自己干过，你觉得呢？' },
  experienced: { userMessage: '我之前真做过两年前台，面试时怎么介绍？' },
  sensitive: { userMessage: '有什么报名要求？' },
  hometown: { userMessage: '想在住处附近上班，报名要填什么？' },
  quota: { userMessage: '我要晚两天才能办好健康证，这个位置能等我吗？' },
  insurance: { userMessage: '这家怎么排班？' },
  insuranceAsked: { userMessage: '这家会给我交社保吗？' },
  insuranceBefore: {
    userMessage: '我问的是第一家。',
    recentUserTexts: ['这两份里有交社保的吗？', '我问的是第一家。'],
  },
  insuranceForm: {
    userMessage: '报名表给我吧。',
    toolCalls: [precheck({ success: true, bookingChecklist: { templateText: insuranceField } })],
  },
  video: { userMessage: '面试在哪儿？', toolCalls: [location('视频面试', 'interview', true)] },
  workplace: { userMessage: '上班的店在哪？', toolCalls: [location('视频面试', 'store', false)] },
  onsite: { userMessage: '面试在哪儿？', toolCalls: [location('线下面试', 'interview', false)] },
  noMatch: {
    userMessage: '这家还有岗位吗？',
    toolCalls: [
      jobs({
        resultCount: 0,
        errorType: 'job_list.no_results',
        noMatchScript: { nextAction: 'wait_for_inventory' },
      }),
    ],
  },
  missingJob: {
    userMessage: '这家还在招吗？',
    toolCalls: [precheck({ success: false, errorType: 'precheck.job_not_found' })],
  },
  booked: { userMessage: '面试安排好了吗？', toolCalls: [booked] },
  bookFail: {
    userMessage: '报名办好了吗？',
    toolCalls: [book({ success: false, message: '未能提交报名' })],
  },
  waitNotice: {
    userMessage: '哪天面试？',
    toolCalls: [
      book({
        success: true,
        workOrderId: 12,
        requestInfo: { interviewTime: null },
        _confirmedInterviewTimeHuman: '未指定面试时间：面试官会直接电话联系候选人确认',
      }),
    ],
  },
  slots: { userMessage: '最早哪天能约？', toolCalls: [available(false)] },
  selected: { userMessage: '就选12月7日，能约吗？', toolCalls: [available(true)] },
  change: { userMessage: '能把三点的面试改到三点半吗？', toolCalls: [currentOrder] },
  changed: { userMessage: '能把三点的面试改到三点半吗？', toolCalls: [currentOrder, modify(true)] },
  fuzzy: {
    userMessage: '想找清和的工作。',
    toolCalls: [aliases([{ brandName: '青禾', score: 0.94 }])],
  },
  ambiguous: {
    userMessage: '想找清和的工作。',
    toolCalls: [
      aliases([
        { brandName: '青禾', score: 0.91 },
        { brandName: '清禾', score: 0.88 },
      ]),
    ],
  },
  unknownBooking: { userMessage: '报名有结果了吗？' },
  emptyBooking: { userMessage: '报名有结果了吗？', activeBookings: [] },
  cancel: { userMessage: '帮忙取消这次面试吧。' },
  cancelFail: { userMessage: '帮忙取消这次面试吧。', toolCalls: [cancel(false)] },
  modifyFail: { userMessage: '帮我改下时间吧。', toolCalls: [modify(false)] },
  canceled: { userMessage: '帮忙取消这次面试吧。', toolCalls: [cancel(true)] },
  search: { userMessage: '附近有合适岗位吗？' },
  searched: {
    userMessage: '附近有合适岗位吗？',
    toolCalls: [jobs({ resultCount: 0, rawData: { result: [] } })],
  },
  salary: { userMessage: '这家的工资和排班怎么样？' },
  salarySeen: {
    userMessage: '这家时薪多少？',
    sessionJobs: [hourly],
    sessionJobFactTexts: ['青禾东门店店员，时薪24元。'],
  },
  oneBrand: { userMessage: '我只想看必胜客。', toolCalls: [applied('必胜客')] },
  twoBrands: { userMessage: '必胜客和麦当劳都行。', toolCalls: [applied('必胜客', '麦当劳')] },
  numericBrand: { userMessage: '找成都你六姐。', toolCalls: [applied('成都你六姐')] },
  payWeek: { userMessage: '工资什么时候发？', toolCalls: [weekly] },
  payDaily: {
    userMessage: '工资是日结吗？',
    toolCalls: [jobs({ resultCount: 1, rawData: { salaryPeriod: '日结' } })],
  },
  payTiers: {
    userMessage: '工时升档怎么算？',
    toolCalls: [
      jobs({
        resultCount: 1,
        rawData: {
          salaryPeriod: '周结',
          salaryDesc: '当月工时累计满100小时升档，次月清零；每周发工资。',
        },
      }),
    ],
  },
  multiPay: {
    userMessage: '这几家发工资的时间有什么区别？',
    toolCalls: [
      jobs({
        resultCount: 3,
        markdown: [
          '> 青禾东门店，薪资：时薪18元，周结，每周三发',
          '> 木林西街店，薪资：时薪23元，月结，每月15号发',
          '> 白石北门店，薪资：时薪26元，月结，每月8号发',
          '## 1. 青禾东门店',
          '#### 薪资方案 1（正式）',
          '- **结算周期**: 周结算, 每周三发薪',
        ].join('\n'),
      }),
    ],
  },
  twoPaySearches: {
    userMessage: '日结和月结的分别有哪些？',
    toolCalls: [
      jobs({ resultCount: 1, markdown: '## 木林店员\n- **结算周期**: 月结算, 次月10日发放' }),
      jobs({ resultCount: 1, markdown: '## 青禾店员\n- **结算周期**: 日结算, 当天发' }),
    ],
  },
  socialOnly: {
    userMessage: '我还在上学，这家能收我吗？',
    studentAcceptance: {
      candidateIsStudent: true,
      jobs: [{ jobId: 10, studentTier: 'social_only' }],
    },
  },
  anyStudent: {
    userMessage: '我还在上学，这家能收我吗？',
    studentAcceptance: { candidateIsStudent: true, jobs: [{ jobId: 10, studentTier: 'any' }] },
  },
  partTime: { userMessage: '青禾店员收入怎么算？', sessionJobs: [hourly] },
  fullTime: { userMessage: '木林全职岗位收入怎么算？', sessionJobs: [salaried] },
} satisfies Record<string, Scenario>;

export type ScenarioId = keyof typeof SCENARIOS;
export function stateFor(scenario: ScenarioId, replyText: string) {
  return { toolCalls: [], ...SCENARIOS[scenario], replyText };
}
