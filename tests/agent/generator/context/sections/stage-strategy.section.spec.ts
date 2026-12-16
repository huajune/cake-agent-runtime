import {
  StageOverviewSection,
  StageStrategySection,
} from '@agent/generator/context/sections/procedural/stage-strategy.section';
import { StageGoalConfig } from '@biz/strategy/types/strategy.types';
import type { PromptModel } from '@agent/generator/context/context.types';
import { promptModelOf, renderSection } from '../../../../helpers/prompt-model.fixture';

describe('StageStrategySection', () => {
  const section = new StageStrategySection();
  const overviewSection = new StageOverviewSection();

  const makeStage = (overrides?: Partial<StageGoalConfig>): StageGoalConfig => ({
    stage: 'trust_building',
    label: '建立信任',
    description: '初次接触，建立信任',
    primaryGoal: '建立信任关系',
    successCriteria: ['候选人愿意沟通'],
    ctaStrategy: ['用轻量提问引导'],
    disallowedActions: ['跳过自我介绍'],
    ...overrides,
  });

  const makeCtx = (currentStage?: string): PromptModel => {
    const stages = [
      makeStage(),
      makeStage({
        stage: 'job_consultation',
        label: '岗位咨询',
        description: '根据候选人意向匹配岗位',
        primaryGoal: '回答岗位问题',
      }),
    ];
    return promptModelOf({
      strategy: {
        ...promptModelOf().strategy,
        stages,
        currentStage: currentStage
          ? (stages.find((stage) => stage.stage === currentStage) ?? null)
          : null,
      },
    });
  };
  const build = (sectionToBuild: StageStrategySection | StageOverviewSection, model: PromptModel) =>
    renderSection(sectionToBuild, model);

  it('should format current stage strategy with all fields', () => {
    const block = build(section, makeCtx('trust_building'));

    expect(block).toContain('[当前阶段策略]');
    expect(block).toContain('trust_building — 建立信任');
    expect(block).toContain('建立信任关系');
    expect(block).toContain('候选人愿意沟通');
    expect(block).toContain('用轻量提问引导');
    expect(block).toContain('跳过自我介绍');
  });

  it('开场尚未切换阶段时不重复首问，首轮和其它阶段保留原策略', () => {
    const current = makeCtx('trust_building');
    const afterOpening = { ...promptModelOf().memory!, isOpening: false };
    const followUp = build(section, { ...current, memory: afterOpening });
    expect(followUp).toContain('首问引导不再适用');
    expect(followUp).toContain('不追问位置');
    expect(followUp).toContain('用轻量提问引导');
    expect(followUp).toContain('跳过自我介绍');
    expect(
      build(section, { ...current, memory: { ...afterOpening, isOpening: true } }),
    ).not.toContain('首问引导不再适用');
    expect(build(section, { ...makeCtx('job_consultation'), memory: afterOpening })).not.toContain(
      '首问引导不再适用',
    );
  });

  it('keeps the all-stage overview byte-stable across current stages', () => {
    const trustBlock = build(overviewSection, makeCtx('trust_building'));
    const consultationBlock = build(overviewSection, makeCtx('job_consultation'));

    expect(trustBlock).toBe(consultationBlock);
    expect(trustBlock).toContain('[所有阶段概览]');
    expect(trustBlock).toContain('  trust_building');
    expect(trustBlock).toContain('初次接触，建立信任');
    expect(trustBlock).toContain('  job_consultation');
    expect(trustBlock).toContain('根据候选人意向匹配岗位');
    expect(trustBlock).not.toContain('→');
  });

  it('should include advance stage hint', () => {
    const block = build(overviewSection, makeCtx());

    expect(block).toContain('advance_stage');
    expect(block).toContain('先单独调用');
    expect(block).toContain('effectiveStageStrategy');
  });

  it('renders no current-stage block when the resolver supplied no stage', () => {
    expect(build(section, makeCtx())).toBe('');
  });

  it('should render the correct current stage without duplicating the static overview', () => {
    const block = build(section, makeCtx('job_consultation'));

    expect(block).toContain('阶段: job_consultation');
    expect(block).not.toContain('[所有阶段概览]');
    expect(block).not.toContain('[阶段推进提示]');
  });

  it('should handle string ctaStrategy', () => {
    const ctx = makeCtx();
    (ctx.strategy.stages[0] as StageGoalConfig).ctaStrategy = '单条策略' as unknown as string[];
    ctx.strategy.currentStage = ctx.strategy.stages[0];

    const block = build(section, ctx);

    expect(block).toContain('单条策略');
  });
});
