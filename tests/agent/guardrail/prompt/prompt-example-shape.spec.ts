import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { REGISTERED_PROMPT_EXAMPLE_VALUES } from '@agent/guardrail/prompt/example-registry';
import { BUSINESS_TOPICS } from '@agent/generator/context/manual-loader';
import { OUTPUT_SCENARIOS, OUTPUT_TOPICS } from '@agent/guardrail/output/topics';
import { CANDIDATE_PHONE_RE } from '@resolution/candidate/phone';

interface PromptSurface {
  id: string;
  source: string;
}

interface TextFragment {
  text: string;
  line: number;
}

interface ExampleShapeViolation {
  source: string;
  line: number;
  kind: 'person_name' | 'store_name' | 'phone' | 'place_name';
  value: string;
}

const PROMPT_ASSETS: readonly PromptSurface[] = [
  ...BUSINESS_TOPICS.map((topic) => ({
    id: `business-${topic}`,
    source: `src/agent/generator/context/sections/procedural/rules/${topic.toLowerCase()}.md`,
  })),
  {
    id: 'candidate-consultation',
    source: 'src/agent/generator/context/sections/procedural/candidate-consultation.md',
  },
];

/** ContextService.registerSections 的 13 个模型可见 section；final-check 复合 section 产出两个块。 */
const PROMPT_SECTION_BUILDERS: readonly PromptSurface[] = [
  {
    id: 'identity',
    source: 'src/agent/generator/context/sections/procedural/identity.section.ts',
  },
  {
    id: 'base-manual',
    source: 'src/agent/generator/context/sections/section.ts',
  },
  {
    id: 'final-check',
    source: 'src/agent/generator/context/sections/procedural/final-check.section.ts',
  },
  {
    id: 'red-lines',
    source: 'src/agent/generator/context/sections/procedural/red-lines.section.ts',
  },
  {
    id: 'thresholds',
    source: 'src/agent/generator/context/sections/procedural/thresholds.section.ts',
  },
  {
    id: 'stage-overview',
    source: 'src/agent/generator/context/sections/procedural/stage-strategy.section.ts',
  },
  {
    id: 'stage-strategy',
    source: 'src/agent/generator/context/sections/procedural/stage-strategy.section.ts',
  },
  {
    id: 'memory',
    source: 'src/agent/generator/context/sections/semantic/memory.section.ts',
  },
  {
    id: 'turn-hints',
    source: 'src/agent/generator/context/sections/working/turn-hints.section.ts',
  },
  {
    id: 'hard-constraints',
    source: 'src/agent/generator/context/sections/working/hard-constraints.section.ts',
  },
  {
    id: 'datetime',
    source: 'src/agent/generator/context/sections/working/datetime.section.ts',
  },
  {
    id: 'channel',
    source: 'src/agent/generator/context/sections/procedural/channel.section.ts',
  },
  {
    id: 'group-inventory',
    source: 'src/agent/generator/context/sections/working/group-inventory.section.ts',
  },
];

/** 全部一线工具的 description / schema describe 模型可见面；显式枚举防新文件静默漏扫。 */
const TOOL_DESCRIPTION_BUILDERS: readonly PromptSurface[] = [
  { id: 'advance-stage', source: 'src/tools/advance-stage.tool.ts' },
  { id: 'cancel-work-order', source: 'src/tools/duliday-cancel-work-order.tool.ts' },
  { id: 'interview-booking', source: 'src/tools/duliday-interview-booking.tool.ts' },
  { id: 'interview-precheck', source: 'src/tools/duliday-interview-precheck.tool.ts' },
  { id: 'job-list', source: 'src/tools/duliday-job-list.tool.ts' },
  { id: 'modify-interview-time', source: 'src/tools/duliday-modify-interview-time.tool.ts' },
  { id: 'geocode', source: 'src/tools/geocode.tool.ts' },
  { id: 'invite-to-group', source: 'src/tools/invite-to-group.tool.ts' },
  { id: 'raise-risk-alert', source: 'src/tools/raise-risk-alert.tool.ts' },
  { id: 'read-resume-attachment', source: 'src/tools/read-resume-attachment.tool.ts' },
  { id: 'recall-history', source: 'src/tools/recall-history.tool.ts' },
  { id: 'request-handoff', source: 'src/tools/request-handoff.tool.ts' },
  { id: 'save-image-description', source: 'src/tools/save-image-description.tool.ts' },
  { id: 'send-store-location', source: 'src/tools/send-store-location.tool.ts' },
  { id: 'skip-reply', source: 'src/tools/skip-reply.tool.ts' },
];

/**
 * 工具面扫描豁免表。初始为空；未来新增豁免必须在值中写明该 *.tool.ts 不含任何
 * 模型可见 description/schema 文本的具体理由，禁止无理由绕过文件系统棘轮。
 */
const TOOL_DESCRIPTION_FILE_EXEMPTIONS: Readonly<Record<string, string>> = {};

function listToolSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = resolve(directory, entry.name);
    if (entry.isDirectory()) return listToolSourceFiles(absolutePath);
    if (!entry.isFile() || !entry.name.endsWith('.tool.ts')) return [];
    return [relative(process.cwd(), absolutePath).replaceAll('\\', '/')];
  });
}

const EXTRACTION_PROMPTS: readonly PromptSurface[] = [
  {
    id: 'session-extraction',
    source: 'src/memory/short-term/extraction.prompt.ts',
  },
];

/** 主回复之外同样会送给模型的规则与字段说明；group task 提示词不在本次清理范围。 */
const AUXILIARY_PROMPTS: readonly PromptSurface[] = [
  { id: 'reengagement', source: 'src/agent/reengagement/reengagement.agent.ts' },
  { id: 'reengagement-scenarios', source: 'src/agent/reengagement/scenario-registry.ts' },
  {
    id: 'image-description',
    source: 'src/channels/wecom/message/application/image-description.service.ts',
  },
  { id: 'memory-extraction-schema', source: 'src/memory/short-term/short-term.types.ts' },
  { id: 'memory-consolidation', source: 'src/memory/long-term/consolidation.service.ts' },
  { id: 'reply-repair', source: 'src/agent/reply-repair/reply-repair.agent.ts' },
  { id: 'booking-guards', source: 'src/tools/booking/booking-guards.util.ts' },
  { id: 'collection-rejection', source: 'src/tools/collection/rejection-renderer.ts' },
  { id: 'post-booking-invite', source: 'src/tools/invite/post-booking-group-invite.ts' },
  { id: 'job-list-render', source: 'src/tools/job-list/render.util.ts' },
  { id: 'brand-store-guidance', source: 'src/tools/job-list/brand-stores.util.ts' },
  { id: 'welfare-guidance', source: 'src/tools/job-list/welfare-facts.util.ts' },
  { id: 'repeat-query-guidance', source: 'src/tools/shared/job-list-query-signature.ts' },
  { id: 'guardrail-policy', source: 'src/agent/guardrail/output/topics/policy.ts' },
  { id: 'guardrail-question-prefix', source: 'src/agent/guardrail/output/topics/define-topic.ts' },
  ...OUTPUT_SCENARIOS.map(({ policy }) => ({
    id: 'guard-' + policy.id,
    source: 'src/' + policy.source,
  })),
  ...Object.keys(OUTPUT_TOPICS).map((theme) => ({
    id: `output-guard-${theme}`,
    source: `src/agent/guardrail/output/topics/${theme}/topic.ts`,
  })),
  {
    id: 'internal-info-feedback',
    source: 'src/agent/reply-text/model-output-artifacts.ts',
  },
];

const ALL_SURFACES = [
  ...PROMPT_ASSETS,
  ...PROMPT_SECTION_BUILDERS,
  ...TOOL_DESCRIPTION_BUILDERS,
  ...EXTRACTION_PROMPTS,
  ...AUXILIARY_PROMPTS,
] as const;

// CI 静态形状扫描，不参与任何运行时自然语言裁决。姓名只认「姓名/名字：值」或紧邻
// 姓名语境、以常见姓氏开头的引号串；避免把“周结算”“陆家嘴”等普通短语误作人名。
const EXPLICIT_NAME_VALUE = /(?:姓名|名字)\s*[：:]\s*([一-鿿]{2,4})/gu;
const QUOTED_CJK_VALUE = /["“「『]([一-鿿]{2,4})["”」』]/gu;
const COMMON_SURNAME_PREFIXES = new Set([
  ...'赵钱孙李周吴郑王冯陈卫蒋沈韩杨朱秦许何吕张曹金魏陶姜谢彭鲁韦马方袁柳史唐薛雷贺倪汤罗郝安常傅顾孟黄萧尹姚汪毛戴宋熊董梁杜阮贾郭林徐高夏蔡田胡霍陆邓曾廖钟',
]);
const PERSON_CONTEXT_MARKERS = ['姓名', '名字', '真名', '称呼', '昵称'];
// BL1：静态 prompt/schema 的门店字段示例值。只在 applied_store/应聘门店示例或显式
// 「门店名(称)：」结构中取值，避免把普通业务规则误判为虚构门店。
// 这是 CI 源码扫描，不参与运行时开放自然语言裁决。
const EXPLICIT_STORE_VALUE =
  /(?:(?:applied_store|应聘门店)[^\n]{0,24}(?:例如|如)\s*[：:]?|门店(?:名|名称)?\s*[：:])\s*[（(]?\s*["“「『]?([一-鿿]{2,16}(?:店|广场|中心))/gu;

// 具体地名示例（2026-10-09 漕宝路 case：geocode 教学示例里的「"漕宝路地铁站"→上海」被模型当成
// 候选人位置复述）。只抓两种封闭形态：引号里以路/街/大道/站结尾的具体地名，以及「"地名"→城市」映射示例。
// 跨城通名黑名单（万达广场/人民广场 等）不以这两种形态出现，属设计需要，不受影响。
const QUOTED_STREET_OR_STATION =
  /["“「『]([一-鿿]{2,8}(?:路|街|大道|地铁站|火车站|高铁站|站))["”」』]/gu;
const QUOTED_PLACE_TO_CITY_MAPPING =
  /["“「『]([一-鿿]{2,8})["”」』]\s*(?:→|->|=>)\s*[一-鿿]{2,4}市?(?=$|[、，,。；;\s"”」)）])/gu;
/** 只有站点类型、没有专名的通用词（火车站/长途汽车站）不是具体地名。 */
const GENERIC_STATION_TYPE = /^(?:长途)?(?:火车|汽车|高铁|地铁|客运|公交)站$/u;

function lineOffset(text: string, index: number): number {
  return text.slice(0, index).split('\n').length - 1;
}

function extractTsStringFragments(source: string, fileName: string): TextFragment[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const fragments: TextFragment[] = [];
  const push = (node: ts.Node, text: string): void => {
    fragments.push({
      text,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      push(node, node.text);
    } else if (ts.isTemplateExpression(node)) {
      push(node.head, node.head.text);
      for (const span of node.templateSpans) push(span.literal, span.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return fragments;
}

function readModelVisibleFragments(surface: PromptSurface): TextFragment[] {
  const absolutePath = resolve(process.cwd(), surface.source);
  const source = readFileSync(absolutePath, 'utf8');
  if (surface.source.endsWith('.md')) {
    return [{ text: source.replace(/<!--[\s\S]*?-->/gu, ''), line: 1 }];
  }
  return extractTsStringFragments(source, surface.source);
}

function findViolationsInFragment(fragment: TextFragment, source: string): ExampleShapeViolation[] {
  const violations: ExampleShapeViolation[] = [];
  const seen = new Set<string>();
  const record = (kind: ExampleShapeViolation['kind'], value: string, index: number): void => {
    if (REGISTERED_PROMPT_EXAMPLE_VALUES.has(value)) return;
    const key = `${kind}:${value}:${index}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({
      source,
      line: fragment.line + lineOffset(fragment.text, index),
      kind,
      value,
    });
  };

  for (const match of fragment.text.matchAll(EXPLICIT_NAME_VALUE)) {
    record('person_name', match[1], match.index);
  }
  for (const match of fragment.text.matchAll(QUOTED_CJK_VALUE)) {
    const value = match[1];
    const window = fragment.text.slice(
      Math.max(0, match.index - 16),
      match.index + match[0].length + 16,
    );
    const looksLikeName =
      REGISTERED_PROMPT_EXAMPLE_VALUES.has(value) ||
      (COMMON_SURNAME_PREFIXES.has(value[0]) &&
        PERSON_CONTEXT_MARKERS.some((marker) => window.includes(marker)));
    if (looksLikeName) record('person_name', value, match.index);
  }
  for (const match of fragment.text.matchAll(EXPLICIT_STORE_VALUE)) {
    record('store_name', match[1], match.index);
  }

  for (const match of fragment.text.matchAll(QUOTED_STREET_OR_STATION)) {
    if (!GENERIC_STATION_TYPE.test(match[1])) record('place_name', match[1], match.index);
  }
  for (const match of fragment.text.matchAll(QUOTED_PLACE_TO_CITY_MAPPING)) {
    record('place_name', match[1], match.index);
  }

  const phonePattern = new RegExp(CANDIDATE_PHONE_RE.source, 'gu');
  for (const match of fragment.text.matchAll(phonePattern)) {
    record('phone', match[1], match.index);
  }
  return violations;
}

function scanSurface(surface: PromptSurface): ExampleShapeViolation[] {
  return readModelVisibleFragments(surface).flatMap((fragment) =>
    findViolationsInFragment(fragment, surface.source),
  );
}

describe('prompt example shape CI guard', () => {
  it('keeps the census surface explicit: manifest and topics, 13 sections, tools and extraction', () => {
    expect(PROMPT_ASSETS).toHaveLength(1 + BUSINESS_TOPICS.length);
    expect(PROMPT_SECTION_BUILDERS).toHaveLength(13);
    expect(TOOL_DESCRIPTION_BUILDERS.length).toBeGreaterThanOrEqual(13);
    expect(EXTRACTION_PROMPTS).toHaveLength(1);
    expect(AUXILIARY_PROMPTS).toHaveLength(
      16 + Object.keys(OUTPUT_TOPICS).length + OUTPUT_SCENARIOS.length,
    );
    expect(new Set(ALL_SURFACES.map((surface) => surface.id)).size).toBe(ALL_SURFACES.length);
  });

  it('keeps every src/tools/**/*.tool.ts file covered by the explicit description surface', () => {
    const toolFiles = listToolSourceFiles(resolve(process.cwd(), 'src/tools')).sort();
    const enumerated = new Set(TOOL_DESCRIPTION_BUILDERS.map((surface) => surface.source));
    const exempted = new Set(Object.keys(TOOL_DESCRIPTION_FILE_EXEMPTIONS));

    expect(toolFiles.filter((file) => !enumerated.has(file) && !exempted.has(file))).toEqual([]);
    expect([...exempted].filter((file) => !toolFiles.includes(file))).toEqual([]);
  });

  it('rejects unregistered person-name, store-name, place-name, and phone shapes from every enumerated model-visible surface', () => {
    const violations = ALL_SURFACES.flatMap(scanSurface);
    expect(violations).toEqual([]);
  });

  it('proves the scanner catches unregistered values in production-shaped prompt text', () => {
    const productionShapedPrompt = [
      '[引用 候选人：上一轮资料]',
      '[图片消息]',
      '候选人连续消息一：姓名：王小明',
      '候选人连续消息二：手机号 13712345678',
      '抽取字段：applied_store: 应聘门店（如：“人民广场店”）',
      '[消息发送时间：2026-08-13 10:24:31]',
    ].join('\n');

    expect(
      findViolationsInFragment({ text: productionShapedPrompt, line: 1 }, 'injected-fixture'),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'person_name', value: '王小明' }),
        expect.objectContaining({ kind: 'store_name', value: '人民广场店' }),
        expect.objectContaining({ kind: 'phone', value: '13712345678' }),
      ]),
    );
  });

  it('catches concrete place-name examples such as the retired 漕宝路 geocode mapping', () => {
    const prompt = '假设输入的映射示例："马陆"→上海、"光谷"→武汉、"漕宝路地铁站"→上海';
    expect(findViolationsInFragment({ text: prompt, line: 1 }, 'retired-place')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'place_name', value: '漕宝路地铁站' }),
        expect.objectContaining({ kind: 'place_name', value: '马陆' }),
        expect.objectContaining({ kind: 'place_name', value: '光谷' }),
      ]),
    );
  });

  it('rejects the retired store canary through the same production-shaped detector', () => {
    const prompt = [
      '[引用 招聘经理：请核对门店]',
      '[图片消息]',
      '门店名称：测试门店',
      '[消息发送时间：2026-08-13 10:24:31]',
    ].join('\n');

    expect(findViolationsInFragment({ text: prompt, line: 1 }, 'retired-store')).toEqual([
      expect.objectContaining({ kind: 'store_name', value: '测试门店' }),
    ]);
  });

  it('keeps instructional dialogue and historical incident narratives out of static prompts', () => {
    const violations = ALL_SURFACES.flatMap((surface) =>
      readModelVisibleFragments(surface).flatMap(({ text, line }) =>
        /(?:^|\n)\s*(?:#{1,6}\s+(?:正确示例|错误示例|示例对话|推荐句式|Bad Case)|(?:正确示例|错误示例|示例对话|推荐句式|Bad Case)[:：\n]|(?:[-*]\s*)?[❌✅]\s*(?:示范|示例|候选人))|badcase\s+[a-z0-9]/iu.test(
          text,
        )
          ? [{ source: surface.source, line }]
          : [],
      ),
    );
    expect(violations).toEqual([]);
  });

  it('does not reintroduce retired fictional names through another prompt surface', () => {
    const violations = ALL_SURFACES.flatMap((surface) =>
      readModelVisibleFragments(surface).flatMap(({ text, line }) =>
        /测试娟|粪叉|测试门店/u.test(text) ? [{ source: surface.source, line }] : [],
      ),
    );
    expect(violations).toEqual([]);
  });
});
