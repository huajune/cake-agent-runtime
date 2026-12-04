import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createOutputRuleFinding,
  getOutputRule,
  OUTPUT_RULE_CATALOG,
  type OutputRuleId,
} from '@agent/guardrail/output/output-rule-catalog';
import { deriveRulePolicy } from '@agent/guardrail/output/types';
import { OUTPUT_SCENARIOS, LOCAL_RULES } from '@agent/guardrail/output/topics';
import { OutputGuardrailService } from '@agent/guardrail/output/output-guardrail.service';

const root = resolve(__dirname, '../../../..');

describe('出站守卫目录与执行', () => {
  it('每个场景文件唯一注册到运行时，其目录元数据可以定位到同一实现和可执行测试', async () => {
    const base = 'agent/guardrail/output/topics';
    const path = join(root, 'src', base);
    const files = readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) =>
        readdirSync(join(path, name))
          .filter((file) => /\.(jev|local)\.ts$/.test(file))
          .map((file) => [base, name, file].join('/')),
      );
    expect(files.sort()).toEqual(OUTPUT_RULE_CATALOG.map((rule) => rule.source).sort());
    expect(new Set(OUTPUT_RULE_CATALOG.map((rule) => rule.id)).size).toBe(27);
    expect(new Set(OUTPUT_SCENARIOS.map((rule) => rule.catalogOrder)).size).toBe(27);
    for (const scene of OUTPUT_SCENARIOS) {
      const { source, entrypoint, verification } = scene.policy;
      const module = await import(join(root, 'src', source));
      expect(module[entrypoint]).toBe(scene);
      expect(getOutputRule(scene.policy.id)).toBe(scene.policy);
      expect(existsSync(join(root, verification))).toBe(true);
    }
  });

  it('出站入口实际执行五项本地检查，并按目录顺序和各自策略返回命中', async () => {
    const guard = new OutputGuardrailService(
      {} as never,
      { assess: async () => ({ status: 'ok', scores: {} }) } as never,
      {} as never,
    );
    const expected = LOCAL_RULES.map(({ policy }) => createOutputRuleFinding(policy.id));
    const spies = LOCAL_RULES.map((rule, index) =>
      jest.spyOn(rule, 'detect').mockReturnValue(expected[index] as never),
    );
    try {
      const result = await guard.evaluate({ replyText: '本地检查', toolCalls: [], silent: true });
      expect(spies).toHaveLength(5);
      for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
      expect(result.contradictions).toEqual(expected);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('looks up only registered literal IDs and fails closed for untyped callers', () => {
    const rejectsArbitraryString: string extends OutputRuleId ? false : true = true;
    expect(rejectsArbitraryString).toBe(true);
    expect(() => {
      // @ts-expect-error Unknown detector IDs must also fail during type checking.
      return createOutputRuleFinding('missing_rule', 'hit');
    }).toThrow('Unregistered output rule: missing_rule');
    expect(() => {
      // @ts-expect-error Catalog lookup has no string fallback.
      return getOutputRule('missing_rule');
    }).toThrow('Unregistered output rule: missing_rule');
  });

  it('binds all default policy fields and allows only declared per-hit feedback', () => {
    for (const rule of OUTPUT_RULE_CATALOG) {
      expect(createOutputRuleFinding(rule.id, 'evidence')).toEqual({
        ruleId: rule.id,
        label: 'evidence',
        action: rule.action,
        ...deriveRulePolicy(rule.action),
        allowFailOpen: rule.allowFailOpen,
        severity: rule.severity,
        dataSensitivity: rule.dataSensitivity,
        feedbackPolicy: rule.feedbackPolicy,
        feedbackToGenerator: rule.feedbackToGenerator,
        repairToolNames: rule.repairToolNames,
      });
    }
    expect(
      createOutputRuleFinding('booking_receipt_mismatch', 'evidence', '本次实际时间'),
    ).toMatchObject({
      feedbackToGenerator: '本次实际时间',
      action: getOutputRule('booking_receipt_mismatch').action,
    });
    expect(() => {
      // @ts-expect-error Static feedback rules cannot supply per-hit policy text.
      return createOutputRuleFinding('human_service_phrase_leak', 'evidence', 'replacement');
    }).toThrow('Output rule does not allow per-hit feedback: human_service_phrase_leak');
  });

  it('keeps the six former hard-stop rules explicit while default repair policy remains independent', () => {
    const strictRules = [
      'invalid_model_output',
      'internal_output_leak',
      'meta_narration_reply',
      'discriminatory_screening_leak',
      'sensitive_origin_probe',
      'quota_promise',
    ];
    expect(
      OUTPUT_RULE_CATALOG.filter((rule) => !rule.allowFailOpen).map((rule) => rule.id),
    ).toEqual(strictRules);
    for (const rule of OUTPUT_RULE_CATALOG) {
      expect(['observe', 'repair', 'replan']).toContain(rule.action);
      if (strictRules.includes(rule.id)) {
        expect(rule).toMatchObject({ action: 'repair', severity: 'P0', allowFailOpen: false });
      } else {
        expect(rule.allowFailOpen).toBe(true);
      }
    }
    expect(deriveRulePolicy('repair')).toEqual({
      currentReplySendable: false,
      repairMode: 'rewrite',
    });
  });
});
