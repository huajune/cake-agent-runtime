import { hasAttestedAiDeadline } from '@agent/reengagement/ai-interview-deadline';
import { parseLocalDateTime } from '@infra/utils/date.util';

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
    expect(hasAttestedAiDeadline(message, quote, [{ text: quote, sentAt }], now, yesterday)).toBe(
      allowed,
    );
  });

  it('缺报名事件时不把通知发送日当成报名日', () => {
    expect(
      hasAttestedAiDeadline(
        '今天15:30前完成',
        '报名次日15:30前完成',
        [{ text: '报名次日15:30前完成', sentAt: yesterday }],
        now,
      ),
    ).toBe(false);
  });

  it('不能以另一个来源的钟点补足引文', () => {
    expect(
      hasAttestedAiDeadline(
        '请在今天15:30前完成',
        '明天15:30前完成',
        [
          { text: '明天14:30前完成', sentAt: yesterday },
          { text: '6月26日15:30前完成', sentAt: yesterday },
        ],
        now,
      ),
    ).toBe(false);
  });
});
