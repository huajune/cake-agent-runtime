import { createHash } from 'node:crypto';
import { ContextService } from '@agent/generator/context/context.service';
import { renderPromptBlocks } from '@agent/generator/context/sections/section';
import { PromptInjectionDetector } from '@agent/guardrail/input/prompt-injection-detector';
import { promptModelOf } from '../../helpers/prompt-model.fixture';

describe('Prompt compiler compatibility contract', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-02T00:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('locks block ids, domains, terminal slots, and final prompt bytes for a representative turn', async () => {
    const service = new ContextService();
    await service.onModuleInit();
    const stage = {
      stage: 'job_consultation',
      label: '岗位咨询',
      description: '按真实数据回答岗位问题',
      primaryGoal: '帮助候选人形成明确意向',
      successCriteria: ['问题已回答'],
      ctaStrategy: ['给出下一步'],
      disallowedActions: ['编造岗位'],
    };
    const model = promptModelOf({
      currentTimeText: '2026-09-02 08:00 星期三',
      identity: { botUserId: 'bot-1', nickname: '小蛋糕', gender: '女' },
      strategy: {
        roleSetting: { content: '你是招聘顾问。' },
        persona: { textDimensions: [] },
        redLines: { rules: ['禁止编造岗位信息'], thresholds: [] },
        thresholds: [],
        stages: [stage],
        currentStage: stage,
      } as never,
      memory: {
        ...promptModelOf().memory!,
        adjudication: {
          ...promptModelOf().memory!.adjudication,
          profile: {
            name: {
              value: '张三',
              confidence: 'high',
              source: 'user',
              evidence: '候选人自述',
              updatedAt: '2026-09-02T00:00:00.000Z',
            },
          },
        },
      } as never,
      groupInventory: {
        city: '上海',
        industries: [{ industry: '餐饮', groupCount: 2, availableCount: 1 }],
      },
      security: {
        injectionWarning: {
          category: 'prompt_leak',
          ruleId: 'prompt_leak_1',
          instruction: PromptInjectionDetector.GUARD_INSTRUCTION,
        },
      },
      criticalTurnInstructions: ['本轮必须先核验面试日期。'],
    });

    const result = service.compose(model);

    expect(result.promptBlocks.map((block) => block.id)).toEqual([
      'identity',
      'base-manual',
      'stage-overview',
      'red-lines',
      'candidate-memory',
      'booking-context',
      'datetime',
      'group-inventory',
      'stage-strategy',
      'final-check',
      'input-guard',
      'critical-turn-guard',
    ]);
    expect(result.promptBlocks.map((block) => block.domain)).toEqual([
      'teaching',
      'teaching',
      'teaching',
      'teaching',
      'evidence',
      'evidence',
      'tool_result',
      'tool_result',
      'teaching',
      'teaching',
      'teaching',
      'teaching',
    ]);
    expect(result.promptBlocks.at(-3)?.id).toBe('final-check');
    expect(result.promptBlocks.at(-2)?.id).toBe('input-guard');
    expect(result.promptBlocks.at(-1)?.id).toBe('critical-turn-guard');
    expect(renderPromptBlocks(result.promptBlocks)).toBe(result.systemPrompt);
    // 2026-09-10：示例/事实边界与地理示例收敛，更新已审阅的提示词字节基线。
    // 2026-09-22：运营口径第 0 期（O10 银行卡自检去封禁、O12 最短工期规则）+ 同分支手册在途改动，重锁基线。
    // 2026-09-24：个人账务（银行卡异常/拒绝本人卡/开证明）改走 personal_pay_attendance（final-check + 手册），重锁基线。
    // 2026-10-09：班次按固定全部/组合任选解释，周频独立；统一新约束投影。
    // 2026-10-12：灵活排班按运营规则须接受整个排班区间，手册同步改写，重锁基线。
    // 2026-10-14：手册 T12 补兼职时薪岗不报月薪（用户裁定 #4），重锁基线。
    // 2026-10-14：手册「昵称识别规则」新增企微名称城市线索只作求证（台账 N5a），重锁基线。
    // 2026-10-15：以上两批合并后重锁基线。
    // 2026-10-13：灵活排班改为门店按候选人可上班时间在区间内安排一个完整班次，手册同步改写，重锁基线。
    // 2026-10-14：运营口径补充固定排班多档是否同一天上、超过12小时班次按约8小时介绍，重锁基线。
    // 2026-10-14：超过12小时的班次改为按 6-8 小时兜底，手册说法同步，重锁基线。
    // 2026-10-15：班次规则（10-13/10-14）与 v11.13.1 手册改动合并后重锁基线。
    // 2026-10-19：空预约上下文补充取消/改约禁止索要工单号与转人工口径，重锁基线。
    // 2026-11-04：用户要求 SW-02 区分五险一金明细、购买设置与社保准入；真实接口样例由 insurance-fields.render.spec.ts 覆盖，重锁已批准的提示词基线。
    expect(result.systemPrompt).toContain(
      '候选人要取消或改约时同理：工单号是系统内部编号，严禁向候选人索要工单号；这里查不到工单就调用 request_handoff(reasonCode="modify_appointment") 交人工处理，不要自行调取消/改约工具。',
    );
    expect(result.systemPrompt).toContain('只给门店简称且城市和品牌都未确认时，先问品牌和城市。');
    expect(result.systemPrompt).toContain('岗位只给月出勤时按月说明；没有明确每周天数时说明以门店排班为准。');
    expect(result.systemPrompt).toContain('培训包备注明确费用自理、自付或扣款时，按岗位原文说明');
    expect(createHash('sha256').update(result.systemPrompt).digest('hex')).toBe(
      'fbd0752b960a48b9997be2dcb9c9b5b2e19d5aa5fdeece25c96adddc95a19259',
    );
    expect(result.orderHash).toMatch(/^[a-f0-9]{64}$/);
    // dynamic 的口径是「随回合变化」：身份/红线/阈值/全阶段一览/通道规范只随配置变，
    // 归进动态块会让这份列表覆盖整个稳定前缀，缓存分析就失去意义。
    expect(result.dynamicBlockIds).toEqual([
      'candidate-memory',
      'booking-context',
      'datetime',
      'group-inventory',
      'stage-strategy',
      'input-guard',
      'critical-turn-guard',
    ]);
    expect(result.dynamicBlockIds).not.toContain('identity');
  });
});
