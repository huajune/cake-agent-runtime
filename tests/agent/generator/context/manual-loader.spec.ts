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
    expect(text).toContain('只给门店简称且城市和品牌都未确认时，先问品牌和城市');
    expect(text).toContain('招聘图标题未命中品牌目录时，按工具提供的截图关键词');
    expect(Buffer.byteLength(text)).toBe(57161);
    expect(createHash('sha256').update(text).digest('hex')).toBe(
      '0b1f251e1e02856c60e484e270f4fde9b5363879192998bd50f8a3ffd1d31037',
    );
    expect(text).not.toContain('{{rule:');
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
