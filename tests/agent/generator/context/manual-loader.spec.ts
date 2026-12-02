import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assembleManual,
  loadCandidateManual,
  parseRuleFragments,
} from '@agent/generator/context/manual-loader';

const fragment = (id: string, body = 'rule text') =>
  `<!-- rule:${id} -->\n${body}\n<!-- end-rule:${id} -->`;

describe('business rule manual assembly', () => {
  it('preserves the approved model-visible manual snapshot', async () => {
    const text = await loadCandidateManual(
      join(process.cwd(), 'src/agent/generator/context/sections/procedural'),
    );
    // Original migration baseline: 12090e6f (55,988 bytes; hash recorded in prompt-rule-ledger).
    // 2026-11-04 user-approved SW-02 change separates insuranceFundList / haveInsurance /
    // socialSecurityList. Behavioral coverage: insurance-fields.render + welfare-facts tests.
    expect(text).toContain('候选人分条补充社会身份时');
    expect(text).toContain('候选人与真人经理或助手已明确同一家门店时');
    expect(text).not.toContain('可带这个城市向候选人求证');
    expect(text).toContain(
      '只有昵称、运营备注或群名里的地名时，问“你想在哪个城市、哪个区找工作呀？”',
    );
    expect(text).toContain('只转述本岗位流程或真实通知明确给出的 AI 面试截止时间');
    expect(text).toContain('工单登记时段不能当截止时间');
    expect(text).toContain('只有下一轮通知明确了时间或地址才转述，否则只说通过后等通知');
    expect(text).toContain('不能把原登记时段说成门店线下面试');
    expect(text).toContain('不能把工作门店或首轮地址当作复试地点');
    expect(text).toContain('只给门店简称且城市和品牌都未确认时，先问品牌和城市');
    expect(text).toContain('只转述本岗位流程或真实通知明确给出的 AI 面试截止时间');
    expect(text).toContain('客观条件筛退后沿用本岗结论');
    expect(text).toContain('岗位只给月出勤时按月说明；没有明确每周天数时说明以门店排班为准');
    expect(text).toContain('工具标注门店统筹轮班时，候选人须能配合各班次');
    expect(text).toContain('招聘图标题未命中品牌目录时，按工具提供的截图关键词');
    expect(Buffer.byteLength(text)).toBe(59030);
    expect(createHash('sha256').update(text).digest('hex')).toBe(
      'b475f32500d1e1d73fc115109610a3bb5670de2d9502b683216f4406d705033c',
    );
    expect(text).toContain('只按实际查到的城市、岗位和工种回答');
    expect(text).toContain('不得断言品牌只在某城招聘或其他城市未开店');
    expect(text).toContain('禁止编造微信号或让候选人另加其他个人微信');
    expect(text).toContain('培训包备注明确费用自理、自付或扣款时，按岗位原文说明');
    expect(text).toContain('完成培训后公司会发补贴给他，不用交费');
    expect(text).toContain('金额、耗时和发放条件以该岗位原文为准');
    expect(text).not.toContain('{{rule:');
    expect(text).toContain('工具标注门店统筹轮班时，候选人须能配合各班次');
    expect(text).toContain('招聘图标题未命中品牌目录时，按工具提供的截图关键词在对应城市复查一次');
    expect(text).not.toContain('<!--');
  });

  it('keeps manifest order and whitespace while stripping maintainer information', () => {
    expect(
      assembleManual('before\n{{rule:IB-02}}\n{{rule:IB-01}}\nafter', () =>
        [fragment('IB-01', 'first <!-- private -->'), fragment('IB-02', 'second')].join('\n'),
      ),
    ).toBe('before\nsecond\nfirst\nafter');
  });

  it('rejects missing, duplicate, malformed and nested inclusions', () => {
    expect(() => assembleManual('{{rule:IB-02}}', () => fragment('IB-01'))).toThrow('Missing');
    expect(() => assembleManual('{{rule:IB-01}}{{rule:IB-01}}', () => fragment('IB-01'))).toThrow(
      'Duplicate',
    );
    expect(() => assembleManual('{{rule:../secret}}', () => '')).toThrow('Malformed');
    expect(() =>
      assembleManual('{{rule:IB-01}}', () => fragment('IB-01', '{{rule:IB-02}}')),
    ).toThrow('nested');
    expect(() => parseRuleFragments(fragment('IB-01') + fragment('IB-01'))).toThrow('Duplicate');
    expect(() => parseRuleFragments('<!-- rule:IB-01 -->\nunclosed')).toThrow('Malformed');
    expect(() => parseRuleFragments('unmarked instruction\n' + fragment('IB-01'))).toThrow(
      'outside',
    );
    expect(() => parseRuleFragments(fragment('IB-01', '<!-- comment only -->'))).toThrow('Empty');
    expect(() => parseRuleFragments(fragment('IB-01', fragment('IB-02')))).toThrow('Nested');
    expect(() =>
      assembleManual('{{rule:IB-01}}', () => fragment('IB-01') + fragment('IB-02')),
    ).toThrow('Unreferenced');
  });

  it('fails closed if packaged topic assets are missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cake-rule-assets-'));
    try {
      await mkdir(join(root, 'rules'));
      await writeFile(join(root, 'candidate-consultation.md'), '{{rule:IB-01}}');
      await expect(loadCandidateManual(root)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
