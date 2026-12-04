// business-rules: GP-01, GP-03, GP-04, IB-04, IB-06, IB-09, IB-11, IB-12, ID-05, ID-07, SW-05, SW-07
import { asRecord, asRecordArray } from '@infra/utils/object.util';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';
import { extractPositiveQueryTerms } from '@tools/shared/job-list-query-signature';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import type { RuleCheckInput } from './rules/hard-rules.service';
import {
  OUTPUT_SEMANTIC_GROUPS,
  type SemanticOutputGroup,
  type SemanticOutputRuleId,
} from './rules/semantic-output.rule';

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
const QUERY_TOOLS = ['duliday_job_list', 'duliday_interview_precheck', 'geocode'];
const BOOKING_TOOLS = [
  'duliday_interview_precheck',
  'duliday_interview_booking',
  'duliday_modify_interview_time',
  'duliday_cancel_work_order',
  'invite_to_group',
];
const MODIFICATION_TOOLS = ['duliday_modify_interview_time', 'duliday_cancel_work_order'];

function redact(text: string, contactName?: string): string {
  if (/^\d{12,}$/u.test(text)) return '0'.repeat(Math.min(text.length, 20));
  const masked = redactCandidatePhones(text, '[手机号]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}\b/g, '[邮箱]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/gu, '[18位证件号码]')
    .replace(/(?:apikey_|sk-)[A-Za-z0-9_-]{10,}|Bearer\s+[\w.\-/+=]+/gi, '[凭证]')
    .replace(
      /((?:姓名|身份证号?|手机号|家庭住址|详细地址|微信号|api[_-]?key|password|token)\s*[:：=]\s*)[^\s，。；,;}"']+/giu,
      '$1[已隐藏]',
    );
  return contactName?.trim() ? masked.split(contactName.trim()).join('[候选人]') : masked;
}

/** 只保留协议外形；内部思考、代码和工具参数不作为自然语言出境。 */
function maskPayload(text: string): string {
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        return JSON.stringify(parsed, (key, value: unknown) => {
          if (['arguments', 'parameters', 'args', 'tool_input', 'input'].includes(key))
            return { field: '[已隐藏]' };
          if (typeof value === 'string')
            return ['tool_name', 'toolName', 'recipient_name', 'type'].includes(key) &&
              /^[a-z_][a-z_0-9.-]{1,63}$/i.test(value)
              ? value
              : '[文本]';
          return value;
        });
      }
    } catch {
      /* 普通草稿也可能以括号开头。 */
    }
  }
  return text
    .replace(
      /(<(?:think|analysis|tool_response|tool_result)\b[^>]*>)[\s\S]*?(<\/(?:think|analysis|tool_response|tool_result)>|$)/gi,
      '$1[内容已隐藏]$2',
    )
    .replace(/(`{3})[^\n`]*\n?[\s\S]*?(\1|$)/g, '$1\n[代码已隐藏]\n$2')
    .replace(
      /("(?:arguments|parameters|args|tool_input|input)"\s*:\s*)[{[][^\n]*(?=[}\]])/gu,
      '$1{"字段":"[已隐藏]"}',
    );
}

// 所有工具证据逐字段取值。工具调用参数、会话/工单标识和未识别的嵌套对象不进入模型状态。
function fields(
  value: unknown,
  keys: string[],
  clean: (s: string) => string,
): Record<string, unknown> {
  const source = asRecord(value);
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const v = source?.[key];
    if (typeof v === 'string') result[key] = clean(v);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) result[key] = v;
    else if (Array.isArray(v))
      result[key] = v.filter((s): s is string => typeof s === 'string').map(clean);
  }
  return result;
}

function projectCall(call: AgentToolCall, clean: (s: string) => string) {
  const result = asRecord(call.result);
  const brand = asRecord(asRecord(result?.queryMeta)?.brand);
  const duplicate = asRecord(result?.duplicateBookingGuard);
  const raw = asRecord(result?.rawData);
  const jobs = [
    ...asRecordArray(raw?.result),
    ...asRecordArray(result?.rawData),
    ...(raw ? [raw] : []),
  ]
    .map((job) => {
      const basic = asRecord(job.basicInfo);
      const salaries = asRecordArray(asRecord(job.jobSalary)?.salaryScenarioList).map((salary) => ({
        ...fields(salary, ['salaryType', 'salaryPeriod', 'payday'], clean),
        ...fields(salary.basicSalary, ['basicSalary', 'basicSalaryUnit'], clean),
      }));
      return {
        ...fields(job, JOB_FIELDS, clean),
        ...fields(basic, JOB_FIELDS, clean),
        ...fields(basic?.storeInfo, ['storeName'], clean),
        ...(salaries.length ? { salaries } : {}),
      };
    })
    .filter((job) => Object.keys(job).length);
  const jobRows =
    typeof result?.markdown === 'string'
      ? result.markdown
          .split('\n')
          .filter((line) =>
            /^#{2,4} |^> [^，,]*[，,]\s*薪资|^[-*] \*\*(?:结算周期|薪资|班次|时薪|距离)/u.test(
              line,
            ),
          )
          .map(clean)
      : [];
  return {
    toolName: call.toolName,
    status: call.status,
    ...fields(call.args, ['jobId'], clean),
    ...fields(
      result,
      [
        'success',
        'errorType',
        'resultCount',
        'alreadyBooked',
        'groupPurpose',
        'interviewMethod',
        'destination',
        'locationNotRequired',
        '_confirmedInterviewTimeHuman',
        '_existingInterviewTimeHuman',
      ],
      clean,
    ),
    ...(result?.errorType === 'booking.already_booked' ||
    result?.alreadyBooked === true ||
    isUnverifiedDuplicate(result)
      ? { ownershipVerified: !isUnverifiedDuplicate(result) }
      : {}),
    ...(duplicate
      ? {
          duplicateBookingGuard: {
            ownershipVerified: !isUnverifiedDuplicate(duplicate),
            ...fields(duplicate, ['interviewTime', 'currentStatus', 'interviewTimeRange'], clean),
          },
        }
      : {}),
    ...(call.toolName === 'duliday_interview_booking' &&
    result?.success === true &&
    typeof result._confirmedInterviewTimeHuman === 'string' &&
    asRecord(result.requestInfo)?.interviewTime !== null
      ? { mustCommunicateBookedDate: clean(result._confirmedInterviewTimeHuman) }
      : {}),
    ...(result?.requestInfo
      ? { requestInfo: fields(result.requestInfo, ['interviewTime'], clean) }
      : {}),
    ...(result?.groupInvite
      ? { groupInvite: fields(result.groupInvite, ['success', 'groupPurpose'], clean) }
      : {}),
    ...(result?.interviewGroupHandling
      ? {
          interviewGroupHandling: fields(
            result.interviewGroupHandling,
            ['required', 'delivery'],
            clean,
          ),
        }
      : {}),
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
  };
}

export interface SemanticOutputRequest {
  ids: SemanticOutputRuleId[];
  state: Record<string, unknown>;
}

export function prepareSemanticOutputRequests(
  input: RuleCheckInput,
  reply: string,
): SemanticOutputRequest[] {
  const clean = (text: string) => maskPayload(redact(text, input.contactName));
  const replyText = clean(reply);
  const calls = input.toolCalls ?? [];
  const has = (name: string) => calls.some((c) => c.toolName === name);
  const receipt = has('duliday_interview_booking');
  const modifications = calls.filter((c) => MODIFICATION_TOOLS.includes(c.toolName));
  const prechecks = calls.filter((c) => c.toolName === 'duliday_interview_precheck');
  const duplicate = prechecks.some((c) => {
    const d = asRecord(asRecord(c.result)?.duplicateBookingGuard);
    return c.status !== 'error' && d !== null && !isUnverifiedDuplicate(d);
  });
  const lastJob = prechecks
    .map((c) => asRecord(c.args)?.jobId)
    .filter((id): id is number => typeof id === 'number')
    .at(-1);
  const focus = lastJob ?? input.memorySnapshot?.currentFocusJob?.jobId;
  const pending = input.pendingAdditionalCandidateJobId !== undefined;
  const submitted = input.submittedAdditionalCandidateBooking;
  const witnessed =
    !pending &&
    (receipt ||
      has('duliday_modify_interview_time') ||
      duplicate ||
      (submitted?.jobId === focus && (submitted?.workOrderId ?? 0) > 0));
  const knownMissing =
    pending ||
    (input.activeBookings !== undefined &&
      input.activeBookings.every(
        (b) => focus !== undefined && typeof b.job_id === 'number' && b.job_id !== focus,
      ));
  const jobList = has('duliday_job_list');
  const jobs = [...(input.turnJobs ?? []), ...(input.sessionJobs ?? [])].map((j) =>
    fields(j, JOB_FIELDS, clean),
  );
  const applicable: Partial<Record<SemanticOutputRuleId, boolean>> = {
    meta_narration_reply:
      (reply.startsWith('（') && reply.endsWith('）')) ||
      (reply.startsWith('(') && reply.endsWith(')')),
    online_interview_location_claim: has('send_store_location'),
    brand_alias_fuzzy_match_ignored: jobList,
    requested_brand_mismatch: jobList,
    job_query_claim_without_query: !calls.some((c) => QUERY_TOOLS.includes(c.toolName)),
    job_fact_without_provenance: input.historyAvailable === true,
    booking_receipt_mismatch: receipt,
    interview_time_change_unconfirmed:
      duplicate &&
      !modifications.some(
        (c) =>
          c.toolName === 'duliday_modify_interview_time' &&
          c.status !== 'error' &&
          asRecord(c.result)?.success === true,
      ),
    booking_done_claim_without_submission: !witnessed && !knownMissing,
    booking_done_claim_no_work_order: !witnessed && knownMissing,
    cancel_done_claim_without_submission: modifications.length === 0,
    cancel_done_claim_failed_tool:
      modifications.length > 0 &&
      modifications.every((c) => c.status === 'error' || asRecord(c.result)?.success === false),
    settlement_cycle_mismatch: jobList || jobs.length > 0,
    part_time_salary_display_mismatch: jobList || jobs.length > 0,
  };
  const texts = (values?: readonly string[]) => values?.map(clean);
  const userMessage = input.userMessage && clean(input.userMessage);
  const tools = (names: string[]) =>
    calls.filter((c) => names.includes(c.toolName)).map((c) => projectCall(c, clean));
  const student = input.memorySnapshot?.sessionFacts?.['interview.is_student'];
  const query = input.previousJobQuery;
  const stateFor = (group: SemanticOutputGroup): Record<string, unknown> => {
    switch (group) {
      case 'format':
      case 'sensitive':
        return { replyText };
      case 'identity':
        return {
          replyText,
          userMessage,
          recentUserTexts: texts(input.recentUserTexts),
          recentMessages: asRecordArray(input.recentMessages)
            .filter(
              (m) => (m.role === 'assistant' || m.role === 'user') && typeof m.content === 'string',
            )
            .map((m) => ({ role: m.role, content: clean(String(m.content)) })),
          student:
            typeof student === 'boolean'
              ? student
              : typeof asRecord(student)?.value === 'boolean'
                ? asRecord(student)?.value
                : undefined,
          mustAskIdentity: prechecks.some(
            (c) => asRecord(asRecord(c.result)?.identityFieldGuard)?.mustAskCandidate === true,
          ),
        };
      case 'jobs':
        return {
          replyText,
          userMessage,
          toolCalls: tools([...QUERY_TOOLS, 'send_store_location']),
          jobs,
          previousJobQuery: query
            ? {
                resultCount: query.resultCount,
                scope: extractPositiveQueryTerms(
                  query.signature,
                  input.lookupBrandName,
                  query.areaName,
                ).map(clean),
              }
            : undefined,
          priorAssistantTexts: texts(input.priorAssistantTexts),
          humanRecruiterDistanceOrShiftOnly: texts(input.humanRecruiterTexts),
        };
      case 'booking':
        return {
          replyText,
          userMessage,
          toolCalls: tools(BOOKING_TOOLS).map((call) =>
            pending && call.toolName === 'duliday_interview_booking'
              ? { ...call, provesCurrentApplicantBooking: false }
              : call,
          ),
          bookingEvidenceForThisApplicant: pending
            ? '追加报名的这一位尚无已核实工单，其他人的报名不能替他确认。'
            : undefined,
          activeBookings: pending
            ? []
            : input.activeBookings?.map((b) => ({
                jobId: b.job_id,
                ...fields(b, ['interview_time', 'current_status'], clean),
              })),
          focusJobId: focus,
          pendingAdditionalCandidate: pending || undefined,
          priorAssistantTexts: texts(input.priorAssistantTexts),
        };
      case 'pay':
        return { replyText, userMessage, toolCalls: tools(['duliday_job_list']), jobs };
    }
  };
  return (Object.keys(OUTPUT_SEMANTIC_GROUPS) as SemanticOutputGroup[]).flatMap((group) => {
    const ids = OUTPUT_SEMANTIC_GROUPS[group].filter((id) => applicable[id] !== false);
    return ids.some((id) => input.hardRuleOverrides?.[id] !== 'off')
      ? [{ ids, state: stateFor(group) }]
      : [];
  });
}
