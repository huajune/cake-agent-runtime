import { asRecord } from '@infra/utils/object.util';
import { redactJevText } from '../../jev-text-redaction';
import type { OutputGuardContext } from '../types';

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

export function createEvidenceContext(input: OutputGuardContext, reply: string) {
  const clean = (text: string) => maskPayload(redactJevText(text, input.contactName));
  return { input, reply, replyText: clean(reply), clean, calls: input.toolCalls ?? [] };
}
export type EvidenceContext = ReturnType<typeof createEvidenceContext>;
