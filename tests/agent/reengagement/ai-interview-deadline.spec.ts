import { hasAttestedAiDeadline } from '@agent/reengagement/ai-interview-deadline';
import { parseLocalDateTime } from '@infra/utils/date.util';
import type { ProactiveMemoryRecall } from '@memory/memory.service';
import { StorageMessageSource, StorageMessageType } from '@enums/storage-message.enum';

const now = parseLocalDateTime('2026-06-24 08:00:00')!.getTime();
const yesterday = parseLocalDateTime('2026-06-23 23:59:00')!.getTime();

describe('AI 面试回复的具体日期、钟点与引文', () => {
  it.each([
    ['请在今天15:30前完成', '报名次日１５：３０前完成', null, true],
    ['请在明天15:30前完成', '报名次日１５：３０前完成', null, false],
    ['请在报名次日15:30前完成', '报名次日１５：３０前完成', null, true],
    ['请在今天15:30前完成', '明天１５：３０前完成', null, false],
    ['请在今天15:30前完成', '2026年6月24日15点半前完成', null, true],
    ['请在今天15:30前完成', '6月24日15点半前完成', null, true],
    ['请在明天15:30前完成', '6月24日15点半前完成', null, false],
    ['今天，最迟15:30前完成', '明天，最晚下午三点半前完成', yesterday, true],
    ['明天，最迟15:30前完成', '明天，最晚下午三点半前完成', yesterday, false],
    ['请在15:30前完成', '2026年6月23日15点半前完成', null, false],
    ['请在15:30前完成', '2026年6月25日15点半前完成', null, false],
    ['最晚今天完成', '最晚明天完成', yesterday, true],
    ['截止日期是明天', '最晚明天完成', yesterday, false],
    ['明天必须在15:30前完成AI面试。', '今天15:30前完成AI面试', now, false],
    ['明天必须在15:30前完成AI面试。', '明天15:30前完成AI面试', now, true],
    ['请在明天之内完成AI面试。', '', null, false],
    ['今天方便可做，早点或晚一点都行', '', null, true],
  ] as const)('%s / %s', (message, quote, sentAt, allowed) => {
    expect(
      hasAttestedAiDeadline(message, quote, {
        now,
        messages: sentAt === null ? [] : [{ role: 'user', content: quote, timestamp: sentAt }],
        booking: {
          signUpTime: new Date(yesterday).toISOString(),
          interviewRequirement: sentAt === null ? quote : undefined,
        },
      }),
    ).toBe(allowed);
  });

  it('缺报名事件时不把通知发送日当成报名日', () => {
    expect(
      hasAttestedAiDeadline('今天15:30前完成', '报名次日15:30前完成', {
        messages: [{ role: 'user', content: '报名次日15:30前完成', timestamp: yesterday }],
        now,
      }),
    ).toBe(false);
  });

  it('不能以另一个来源的钟点补足引文', () => {
    expect(
      hasAttestedAiDeadline('请在今天15:30前完成', '明天15:30前完成', {
        messages: [
          { role: 'user', content: '明天14:30前完成', timestamp: yesterday },
          { role: 'user', content: '6月26日15:30前完成', timestamp: yesterday },
        ],
        now,
      }),
    ).toBe(false);
  });

  describe('本次报名的证据窗口', () => {
    const quote = '6月24日15:30前完成';
    const booking = { signUpTime: new Date(now).toISOString() };
    const afterSuffix = '\n[消息发送时间：2026-06-24 08:01 星期三]';
    const beforeSuffix = '\n[消息发送时间：2026-06-24 07:59 星期三]';
    const user: ProactiveMemoryRecall['recentMessages'][number] = { role: 'user', content: quote };
    const human: typeof user = {
      role: 'assistant',
      content: quote,
      source: StorageMessageSource.MOBILE_PUSH,
      messageType: StorageMessageType.TEXT,
      isSelf: true,
    };
    it.each([
      '2026-06-24 08:00:00.250',
      '2026-06-24T08:00:00.250',
      '2026-06-24T00:00:00.250Z',
      '2026-06-23T20:00:00.250-04:00',
    ])('报名时间 %s 等价，逐毫秒裁决候选人消息', (signUpTime) => {
      const matches = (timestamp: number) =>
        hasAttestedAiDeadline(quote, quote, {
          messages: [{ ...user, timestamp }],
          booking: { signUpTime },
          now,
        });
      expect(matches(now + 249)).toBe(false);
      expect(matches(now + 250)).toBe(true);
    });

    it.each([
      ['报名后候选人原话', { ...user, timestamp: now + 1 }, true],
      [
        '报名后转发他人旧通知，正文没有截止时间',
        { ...user, content: `[引用 小王：${quote}]\n这还是上次的吗？`, timestamp: now },
        false,
      ],
      [
        '报名后转发且自己另行给出截止时间',
        { ...user, content: `[引用 小王：地址发我]\n本次通知是${quote}`, timestamp: now },
        true,
      ],
      [
        '报名后模型生成的图片描述',
        { ...user, content: `[图片消息] 图中文字为${quote}`, timestamp: now },
        false,
      ],
      ['报名同毫秒的真人消息', { ...human, timestamp: now }, true],
      [
        '同分钟早于报名一毫秒',
        { ...human, timestamp: now - 1, content: quote + afterSuffix },
        false,
      ],
      [
        '原始时间晚于报名、后缀更早',
        { ...user, timestamp: now + 1, content: quote + beforeSuffix },
        true,
      ],
      ['旧窗口仅有报名后时间后缀', { ...human, content: quote + afterSuffix }, true],
      ['早于报名的旧窗口时间后缀', { ...user, content: quote + beforeSuffix }, false],
      [
        '正文转述另一次发送时间',
        { ...user, content: quote + afterSuffix + '，这是我转发的。' },
        false,
      ],
      [
        '正文较晚、真实末尾时间较早',
        { ...user, content: quote + afterSuffix + beforeSuffix },
        false,
      ],
      ['无发信时间，正文含绝对截止日期', user, false],
      ['原始毫秒超出日历范围', { ...user, timestamp: Number.MAX_VALUE }, false],
      ['无效原始时间，虽有后缀', { ...user, timestamp: NaN, content: quote + afterSuffix }, false],
      [
        '模型回复有时间',
        { ...human, source: StorageMessageSource.AI_REPLY, timestamp: now },
        false,
      ],
      ['主动复聊有时间', { ...human, payloadSource: 'reengagement', timestamp: now }, false],
    ] as const)('%s', (_label, entry, expected) => {
      expect(hasAttestedAiDeadline(quote, quote, { messages: [entry], booking, now })).toBe(
        expected,
      );
    });

    it.each(['aiProcessRemark', 'interviewRequirement'] as const)('本工单 %s 独立作证', (field) => {
      expect(
        hasAttestedAiDeadline(quote, quote, {
          messages: [{ ...user, timestamp: now - 1 }],
          booking: { ...booking, [field]: quote },
          now,
        }),
      ).toBe(true);
    });

    it('无有效报名时间时仍可核对聊天里的绝对截止，缺日期的相对时限保持未知', () => {
      const evidence = { messages: [user], booking: { signUpTime: '无效' }, now };
      expect(hasAttestedAiDeadline(quote, quote, evidence)).toBe(true);
      expect(
        hasAttestedAiDeadline('明天15:30前完成', '明天15:30前完成', {
          ...evidence,
          messages: [{ ...user, content: '明天15:30前完成' }],
        }),
      ).toBe(false);
    });
  });
});
