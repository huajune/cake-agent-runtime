import {
  evaluateBookingNameGate,
  evaluateBookingPhoneGate,
  isNameAuthoritative,
  isNameOnlyQuotedSpeaker,
  isPhoneAuthoritative,
} from '@resolution/candidate/identity-attribution';
import { isAssistantQuestionConfirmedInDialogue } from '@resolution/notary/dialogue-confirmation';

const message = (role: 'user' | 'assistant', content: string) => ({ role, content });

describe('candidate identity attribution', () => {
  it('结构化候选人原话可确权姓名和手机号', () => {
    const messages = [message('user', '姓名：兮兮，电话：18271421690')];
    expect(isNameAuthoritative('兮兮', messages)).toBe(true);
    expect(isPhoneAuthoritative('18271421690', messages)).toBe(true);
    expect(evaluateBookingNameGate('兮兮', messages)).toEqual({ decision: 'allow' });
    expect(evaluateBookingPhoneGate('18271421690', messages)).toEqual({ decision: 'allow' });
  });

  it('引用前缀里的经理名不能成为候选人姓名', () => {
    const messages = [message('user', '[引用 兮兮：这个岗位可以吗] 可以')];
    expect(isNameOnlyQuotedSpeaker('兮兮', messages)).toBe(true);
    expect(evaluateBookingNameGate('兮兮', messages).decision).toBe('reject_collect');
  });

  it('自动打招呼昵称被拒绝', () => {
    const messages = [message('user', '我是兮兮')];
    expect(evaluateBookingNameGate('兮兮', messages).decision).toBe('reject_collect');
  });

  it.each([
    '我的名字是王丽',
    '真名就是王丽',
    '我真名是王丽',
    '我的名字就是王丽',
    '好！我的真名是王丽；收到',
    '好;真名是王丽!',
  ])('同名昵称后的本人声明 %s 可以确权', (declaration) => {
    expect(
      isNameAuthoritative('王丽', [message('user', '我是王丽'), message('user', declaration)]),
    ).toBe(true);
  });

  it.each([
    '方便发一下你的真实姓名吗？',
    '你身份证上的名字是什么呀？',
    '麻烦提供一下你的真实姓名，方便登记',
  ])('本人姓名索取「%s」接受带标点的裸姓名', (question) => {
    expect(
      isNameAuthoritative('王丽', [message('assistant', question), message('user', '王丽。')]),
    ).toBe(true);
    expect(
      isNameAuthoritative('王丽', [
        message('assistant', question),
        message('user', '[引用 小陈：王丽。]'),
      ]),
    ).toBe(false);
  });

  it('只有紧邻索取本人姓名的直接回答能为裸姓名确权', () => {
    const greeting = message('user', '我是王丽');
    const question = message('assistant', '请问你的真实姓名是？');
    const name = message('user', '王丽\n[消息发送时间：2026-12-01 10:24:32]');
    expect(evaluateBookingNameGate('王丽', [greeting, question, name]).decision).toBe('allow');
    for (const messages of [
      [greeting, message('assistant', '请问你朋友的真实姓名是？'), name],
      [greeting, question, message('assistant', '还有其他问题吗？'), name],
      [greeting, question, message('user', '[引用 小陈：王丽] 好的')],
      [greeting, message('user', '他真名是王丽')],
    ]) {
      expect(evaluateBookingNameGate('王丽', messages).decision).toBe('reject_collect');
    }
  });

  it('候选人原文不存在的手机号被拒绝', () => {
    expect(
      evaluateBookingPhoneGate('18271421690', [message('user', '我还没发手机号')]).decision,
    ).toBe('reject_collect');
  });

  it('跨轮“对/确认”不再由本闸门正则解锁', () => {
    const messages = [message('assistant', '手机号是18271421690，对吗？'), message('user', '对')];
    expect(evaluateBookingPhoneGate('18271421690', messages).decision).toBe('reject_collect');
  });

  describe('确认式提案的真实问答对绑定', () => {
    const question = '姓名是兮兮，手机号是18271421690，对吗？';

    it('真实 assistant 问句 + 紧邻候选人肯定短答才成立', () => {
      const messages = [message('assistant', question), message('user', '确认')];
      expect(isAssistantQuestionConfirmedInDialogue(question, '确认', messages)).toBe(true);
    });

    it('模型自报的问句未出现在 assistant 历史时拒绝', () => {
      expect(
        isAssistantQuestionConfirmedInDialogue(question, '确认', [message('user', '确认')]),
      ).toBe(false);
    });

    it.each([
      ['是的', '是的', true],
      ['对的', '对的', true],
      ['没错', '没错', true],
      ['本名', '本名', true],
      ['真名', '真名', true],
      ['没问题', '没问题', true],
      ['不是的', '是的', false],
      ['这是我朋友本名', '本名', false],
      ['[引用 李经理：是的] 我还要想想', '是的', false],
      ['我说的确实是', '是', false],
      ['这次要改，是的', '是的', false],
      ['待确认', '确认', false],
      ['尚未确定', '确定', false],
      ['等我回去确认', '确认', false],
      ['别用这个，好的', '好的', false],
    ] as const)('确认式引文只放行严格整句短答闭集 %s', (text, answer, expected) => {
      expect(
        isAssistantQuestionConfirmedInDialogue(question, answer, [
          message('assistant', question),
          message('user', text),
        ]),
      ).toBe(expected);
    });

    it('同题重新核实仍待答复时不能用上一轮肯定过公证', () => {
      expect(
        isAssistantQuestionConfirmedInDialogue(question, '确认', [
          message('assistant', question),
          message('user', '确认'),
          message('assistant', question),
        ]),
      ).toBe(false);
    });

    it('只认问句后的第一条 user，应答被其他消息隔开时拒绝', () => {
      const messages = [
        message('assistant', question),
        message('user', '我先看看'),
        message('user', '确认'),
      ];
      expect(isAssistantQuestionConfirmedInDialogue(question, '确认', messages)).toBe(false);
    });
  });
});
