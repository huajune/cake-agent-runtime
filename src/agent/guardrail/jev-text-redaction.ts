import { redactCandidatePhones } from '@resolution/candidate/phone';

export function redactJevText(text: string, contactName?: string): string {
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
