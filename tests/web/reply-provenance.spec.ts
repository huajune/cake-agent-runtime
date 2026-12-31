import {
  getReplyLabel,
  getReplyProvenance,
} from '../../web/src/view/chat-records/list/components/MessageDetail/reply-provenance';

describe('聊天记录的发送方标识', () => {
  const archive = { channelType: 'wecom-peashot', messageType: 'TEXT', source: 'UNKNOWN' } as const;
  it.each([
    ['ai', 'AI 发送'],
    ['human', '真人发送'],
  ] as const)('PeaShot 展示后台核对过的 %s', (replySender, label) => {
    expect(getReplyProvenance({ ...archive, replySender })).toBe(replySender);
    expect(getReplyLabel(replySender, archive.channelType)).toBe(label);
  });
  it('未核实、非文本或其他渠道的未知来源不猜测身份', () => {
    expect(getReplyProvenance(archive)).toBeUndefined();
    expect(
      getReplyProvenance({ ...archive, messageType: 'IMAGE', replySender: 'human' }),
    ).toBeUndefined();
    expect(
      getReplyProvenance({ ...archive, channelType: 'wecom-stride', replySender: 'ai' }),
    ).toBeUndefined();
  });
  it('保留平台给出的来源和 Stride 原有显示，操作消息不标真人', () => {
    expect(getReplyProvenance({ ...archive, source: 'API_SEND', replySender: 'human' })).toBe('ai');
    expect(getReplyProvenance({ source: 'AGGREGATED_CHAT_MANUAL' })).toBe('human');
    expect(
      getReplyProvenance({ source: 'MOBILE_PUSH', messageType: 'ROOM_INVITE' }),
    ).toBeUndefined();
    expect(getReplyProvenance({ source: 'AUTO_REPLY' })).toBe('auto');
    expect(getReplyLabel('ai', 'wecom-stride')).toBe('AI');
    expect(getReplyLabel('human', 'wecom-stride')).toBe('真人');
  });
});
