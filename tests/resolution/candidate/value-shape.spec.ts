import { candidateValuesEquivalent } from '@resolution/candidate/value-equivalence';
import { parseWeight, parseHeight } from '@resolution/candidate/height-weight';
import { parseAge } from '@resolution/candidate/age';
import { parsePhone, redactCandidatePhones } from '@resolution/candidate/phone';
import { verifyCitation } from '@resolution/notary/citation-verifier';
import {
  canonicalizeCandidateFieldValue,
  deriveFieldValueFromQuote,
  isValidCandidateFieldShape,
  parseBirthYearAge,
  parseSpokenHeightCm,
  parseSpokenWeightKg,
} from '@resolution/candidate/value-shape';

describe('canonicalizeCandidateFieldValue（数值字段落库规范形）', () => {
  it('口语身高、斤数和出生年共享全角数字归一化', () => {
    expect(parseSpokenWeightKg('１３６斤')).toBe(68);
    expect(parseSpokenHeightCm('１米７５')).toBe(175);
    expect(parseBirthYearAge('９５年的', new Date('2026-12-02T00:00:00Z'))).toBe(31);
    expect(parseBirthYearAge('做了１２年工作', new Date('2026-12-02T00:00:00Z'))).toBeNull();
  });
  it('全角数字通过字段解析与引文公证，并保留完整原文偏移和斤公斤换算', () => {
    const raw = '岗位身高要求１６５以上，㍿，我体重６８ｋｇ';
    const weight = parseWeight(raw);
    expect(weight).toEqual({ value: 68, excerpt: '体重６８' });
    expect(verifyCitation({ quote: weight!.excerpt }, [raw]).verified).toBe(true);
    expect(verifyCitation({ quote: '68' }, [raw]).verified).toBe(true);
    expect(verifyCitation({ quote: '68' }, ['１６８']).verified).toBe(false);
    expect(canonicalizeCandidateFieldValue('weight', '６８ｋｇ')).toBe('68');
    expect(canonicalizeCandidateFieldValue('weight', '１３６斤')).toBe('68');
    expect(parseHeight('身高１７０ｃｍ')).toEqual({ value: 170, excerpt: '身高１７０' });
    expect(parseAge('岗位要求年龄１８至２２，我今年２４')).toEqual({
      value: 24,
      excerpt: '今年２４',
    });
    expect(parsePhone('☎１３９１２３４５６７８')).toEqual({
      value: '13912345678',
      excerpt: '１３９１２３４５６７８',
    });
    expect(redactCandidatePhones('Ａ☎１３９１２３４５６７８', '[电话]')).toBe('Ａ☎[电话]');
  });
  it.each([
    ['weight', '122', '61'],
    ['weight', '130斤', '65'],
    ['weight', '56kg', '56'],
    ['weight', '56 公斤', '56'],
    ['weight', '98', '98'],
    ['weight', '110kg', '110'],
    ['height', '170cm', '170'],
    ['height', '1米75', '175'],
    ['height', '165.0', '165'],
    ['age', '38周岁', '38'],
    ['age', '20岁', '20'],
    ['age', '22', '22'],
    ['age', '二十六岁', '26'],
    ['age', '二十六', '26'],
    ['age', '十八周岁', '18'],
    ['name', ' 张三 ', '张三'],
    ['name', '布海力其木·图拉江', '布海力其木·图拉江'],
    ['name', '艾力•买买提', '艾力·买买提'],
    ['name', '艾力・买买提', '艾力·买买提'],
  ] as const)('%s %s → %s', (field, value, expected) => {
    expect(canonicalizeCandidateFieldValue(field, value)).toBe(expected);
  });

  it.each([
    ['weight', '20'],
    ['weight', '无'],
    ['height', '80'],
    ['age', '75年'],
    ['age', '差不多50'],
    ['age', 'Zhanᴗg·ᰔᩚ'],
    ['age', '99'],
    ['age', '九十九岁'],
    ['age', '二十六个月'],
    ['name', '   '],
  ] as const)('%s %s 没有合法形态 → null', (field, value) => {
    expect(canonicalizeCandidateFieldValue(field, value)).toBeNull();
  });

  it('形态门复用规范形：斤当 kg 的 122 合法（落 61），性别只认男/女', () => {
    expect(isValidCandidateFieldShape('weight', '122')).toBe(true);
    expect(isValidCandidateFieldShape('weight', '20')).toBe(false);
    expect(isValidCandidateFieldShape('age', '38周岁')).toBe(true);
    expect(isValidCandidateFieldShape('age', '75年')).toBe(false);
    expect(isValidCandidateFieldShape('gender', '女生')).toBe(true);
    expect(isValidCandidateFieldShape('gender', '2')).toBe(true);
    expect(isValidCandidateFieldShape('gender', '不确定')).toBe(false);
  });

  it.each(['布海力其木·图拉江', '艾力·买买提', '艾力•买买提', '古丽娜尔·阿布都拉'])(
    '姓名形态门放行间隔号分段的少数民族全名 %s',
    (name) => {
      expect(isValidCandidateFieldShape('name', name)).toBe(true);
    },
  );

  it.each([
    ['艾力·138', '含数字'],
    ['艾力·买买提先生', '称谓后缀'],
    ['艾力·买买提，', '标点'],
    ['艾力· 买买提', '空白'],
    ['艾·买买提', '单字段'],
    ['艾力·买买提·图拉江·阿不都', '超过 3 段'],
    ['布海力其木图拉江', '无间隔号的 8 字仍超单名上限'],
    ['13800138000', '纯数字'],
    ['卢小姐', '称谓后缀'],
  ])('姓名形态门拒收 %s（%s）', (name) => {
    expect(isValidCandidateFieldShape('name', name)).toBe(false);
  });

  it('间隔号变体在值等价上视为同一姓名', () => {
    expect(candidateValuesEquivalent('name', '艾力•买买提', '艾力·买买提')).toBe(true);
    expect(candidateValuesEquivalent('name', '艾力·买买提', '艾力·图拉江')).toBe(false);
  });
});

// 证据化方案 §12 条目 4：口语化表达的白名单归一化。
describe('candidate-fact-normalizers 口语归一化（§12-4）', () => {
  it('"一米六三" → 163cm', () => {
    expect(parseSpokenHeightCm('我一米六三')).toBe(163);
  });

  it('"一米七" → 170cm（单位数补零）', () => {
    expect(parseSpokenHeightCm('身高一米七')).toBe(170);
  });

  it('"九十二斤" → 46kg（斤减半）', () => {
    expect(parseSpokenWeightKg('体重九十二斤')).toBe(46);
  });

  it('"60公斤" 直读', () => {
    expect(parseSpokenWeightKg('60公斤')).toBe(60);
  });

  it('"我03年的" → 按当前年份推算年龄，而不是 3 岁（方案 §1）', () => {
    expect(parseBirthYearAge('我03年的', new Date('2026-08-05'))).toBe(23);
  });

  describe('裸年份（生产 chat 6a8d583b：候选人报「93年」，年龄整轮取不到）', () => {
    const now = new Date('2026-08-28');

    it('无后缀的两位/四位年份都能取到', () => {
      expect(parseBirthYearAge('93年', now)).toBe(33);
      expect(parseBirthYearAge('1993年', now)).toBe(33);
      expect(parseBirthYearAge('93年，虚岁应该是33', now)).toBe(33);
      expect(parseBirthYearAge('陈佚非  93年  15001908960 男 有健康证', now)).toBe(33);
    });

    it('时长语境一律不认——裸年份与工龄同形，收窄用词表才安全', () => {
      expect(parseBirthYearAge('做了10年', now)).toBeNull();
      expect(parseBirthYearAge('工作了12年', now)).toBeNull();
      expect(parseBirthYearAge('12年经验', now)).toBeNull();
      expect(parseBirthYearAge('干了10年以上', now)).toBeNull();
    });

    it('带 的/生/出生 后缀时不受时长词表影响（表述已自证是出生年）', () => {
      expect(parseBirthYearAge('做过的工作不少，我93年的', now)).toBe(33);
      expect(parseBirthYearAge('1993年生', now)).toBe(33);
    });

    it('手机号数字串与越出 14-70 岁的推算结果都不产出年龄', () => {
      expect(parseBirthYearAge('15001908960', now)).toBeNull();
      expect(parseBirthYearAge('干了23年', now)).toBeNull();
    });
  });

  it('deriveFieldValueFromQuote 走完整字段路由：height 键值对与口语并存', () => {
    expect(deriveFieldValueFromQuote('height', '身高：170')).toBe(170);
    expect(deriveFieldValueFromQuote('height', '我一米六三')).toBe(163);
    expect(deriveFieldValueFromQuote('height', '想找晚班工作')).toBeNull();
  });
});

describe('candidateValuesEquivalent 跨形态等价（booking 对账口径）', () => {
  it.each([
    ['height', '163cm', 163],
    ['weight', '46kg', 46],
    ['householdProvince', '安徽省', '安徽'],
    ['gender', 2, '女'],
    ['healthCertificate', 1, '有'],
    ['age', '24岁', 24],
    ['education', '中专', '技校'],
  ] as const)('%s: %p ≡ %p', (field, a, b) => {
    expect(candidateValuesEquivalent(field, a, b)).toBe(true);
  });

  it('不同值不等价，空值恒不等价', () => {
    expect(candidateValuesEquivalent('age', 24, 25)).toBe(false);
    expect(candidateValuesEquivalent('name', '', '')).toBe(false);
  });
});
