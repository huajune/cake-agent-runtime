import { asRecord } from '@infra/utils/object.util';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import type { RuleCheckInput } from './hard-rules.service';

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
export function fields(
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

export function createEvidenceContext(input: RuleCheckInput, reply: string) {
  const clean = (text: string) => maskPayload(redact(text, input.contactName));
  return { input, reply, replyText: clean(reply), clean, calls: input.toolCalls ?? [] };
}
export type EvidenceContext = ReturnType<typeof createEvidenceContext>;
