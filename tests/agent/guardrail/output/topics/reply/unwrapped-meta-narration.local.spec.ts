import { detectUnwrappedMetaNarration } from '@agent/guardrail/output/topics/reply/unwrapped-meta-narration.local';

describe('detectUnwrappedMetaNarration — observe sentinel for third-person self-narration', () => {
  it.each([
    '候选人回复"好"是纯确认词，上轮已完成预约成功回执，本轮无新诉求，应沉默收尾',
    '候选人表示已了解，本轮无新诉求',
    '符合 confirmation_closure 场景，应保持静默',
    '已确认城市：肇庆，候选人本轮没有提出新问题，无需回复',
    'human_takeover 场景，真人经理正在沟通',
  ])('flags: %s', (text) => {
    const hit = detectUnwrappedMetaNarration(text);
    expect(hit?.ruleId).toBe('meta_narration_unwrapped');
    expect(hit?.action).toBe('observe');
  });

  it.each([
    '好的，面试当天记得带身份证，到了门店找你的店长就行～',
    '你看这个时间可以吗？确认后我帮你约',
    '您这边的情况我了解了，稍后同事会联系您',
    '（本轮为真人沟通，AI 保持静默，不插入回复）',
    '我们店里很多候选人都是学生，排班灵活',
    '',
  ])('does not flag candidate-facing wording or the wrapped form: %s', (text) => {
    expect(detectUnwrappedMetaNarration(text)).toBeNull();
  });
});
