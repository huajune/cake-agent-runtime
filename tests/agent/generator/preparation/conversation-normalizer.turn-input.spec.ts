import { normalizeTurnInput } from '@agent/generator/preparation/conversation-normalizer';

describe('normalizeTurnInput', () => {
  it('treats consecutive trailing user messages as one turn', () => {
    const result = normalizeTurnInput(
      {
        messages: [
          { role: 'user', content: '历史问题' },
          { role: 'assistant', content: '历史回复' },
          { role: 'user', content: '我只做兼职' },
          { role: 'user', content: '每周最多两天' },
        ],
      },
      1_000,
    );

    expect(result.currentTurnTexts).toEqual(['我只做兼职', '每周最多两天']);
    expect(result.currentUserMessage).toBe('我只做兼职\n每周最多两天');
    expect(result.laborFormIntent).toEqual(expect.objectContaining({ kind: 'set', value: '兼职' }));
  });

  it('uses the same truncated message set for every downstream view', () => {
    const result = normalizeTurnInput(
      {
        messages: [
          { role: 'user', content: '很长的历史消息' },
          { role: 'assistant', content: '旧回复' },
          { role: 'user', content: '当前消息' },
        ],
      },
      4,
    );

    expect(result.truncatedMessages).toEqual([{ role: 'user', content: '当前消息' }]);
    expect(result.currentTurnTexts).toEqual(['当前消息']);
    expect(result.currentUserMessage).toBe('当前消息');
  });
});
it('本轮文本只保留经理发言后的候选人原话，跳过夹在连发中的工具和系统消息', () => {
  const view = normalizeTurnInput(
    {
      messages: [
        { role: 'user', content: '旧答复' },
        { role: 'assistant', content: '这次呢？' },
        { role: 'user', content: '想做兼职' },
        { role: 'tool', content: '旧岗位' },
        { role: 'system', content: '系统示例' },
        { role: 'user', content: '周日可以' },
      ],
    },
    2000,
  );
  expect(view.currentTurnTexts).toEqual(['想做兼职', '周日可以']);
  expect(view.currentUserMessage).toBe('想做兼职\n周日可以');
});
