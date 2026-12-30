import {
  ordinaryReplyEffects,
  readOrdinaryReplyEffects,
} from '@channels/gateway/ingress/ordinary-reply-effects';
import { TurnFinalizer } from '@agent/runner/turn-finalizer';
import { blocksReplay } from '@agent/generator/tool-call-analysis';

describe('ordinary reply local facts', () => {
  it.each(['duliday_cancel_work_order', 'duliday_modify_interview_time'])(
    'preserves the replay decision for %s when recovering persisted effects',
    (toolName) => {
      for (const success of [true, false]) {
        const effects = ordinaryReplyEffects(
          [{ toolName, args: { workOrderId: 42 }, result: { success } }],
          {
            traceId: 'trace',
            logicalTurnId: 'turn',
            inputOccurredAt: '2026-11-06T01:00:00Z',
            corpId: 'corp',
            userId: 'user',
            chatId: 'chat',
          },
        );
        const { toolCalls } = readOrdinaryReplyEffects(JSON.parse(JSON.stringify(effects)));
        expect(toolCalls).toEqual([{ toolName, args: {}, result: { success, workOrderId: 42 } }]);
        expect(blocksReplay(toolCalls[0])).toBe(success);
      }
    },
  );

  it('keeps work-order outcomes without persisting reply text, arguments or unrelated tools', () => {
    const effects = ordinaryReplyEffects(
      [
        {
          toolName: 'duliday_interview_booking',
          args: { phone: 'private' },
          result: { success: true, workOrderId: 42, name: 'private' },
        },
        { toolName: 'duliday_job_list', args: {}, result: { content: 'unrelated' } },
      ],
      {
        traceId: 'trace',
        logicalTurnId: 'turn',
        inputOccurredAt: '2026-11-06T01:00:00Z',
        corpId: 'corp',
        userId: 'user',
        chatId: 'chat',
      },
    );
    expect(readOrdinaryReplyEffects(effects).toolCalls).toEqual([
      {
        toolName: 'duliday_interview_booking',
        args: {},
        result: { success: true, workOrderId: 42 },
      },
    ]);
    expect(JSON.stringify(effects)).not.toContain('private');
    expect(JSON.stringify(effects)).not.toContain('unrelated');
  });

  it('preserves memoryCorpId alongside turn corpId when both differ', () => {
    const effects = ordinaryReplyEffects([], {
      traceId: 'trace',
      logicalTurnId: 'turn',
      inputOccurredAt: '2026-11-06T01:00:00Z',
      corpId: 'wwa2b1b2411ee5288f',
      memoryCorpId: '68d368d1fa2192479454c295',
      userId: 'user',
      chatId: 'chat',
    });
    const parsed = readOrdinaryReplyEffects(JSON.parse(JSON.stringify(effects)));
    expect(parsed.context.corpId).toBe('wwa2b1b2411ee5288f');
    expect(parsed.context.memoryCorpId).toBe('68d368d1fa2192479454c295');
  });

  it('projects only accepted text and never the full generated remainder', async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    const finalizer = TurnFinalizer.from(run);
    finalizer.settle({ delivered: true, acceptedText: 'first accepted segment' });
    finalizer.settle({ delivered: true, acceptedText: 'must not replace earlier fact' });
    await finalizer.whenSettled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({
      includeAssistantText: true,
      assistantTextOverride: 'first accepted segment',
    });
  });
});
