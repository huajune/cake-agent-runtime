import {
  extractAvailableAfterDate,
  extractAvailableWindow,
  extractLaborForm,
  extractLocation,
  extractPositions,
  extractSalary,
  extractSchedule,
  extractScheduleConstraintStructured,
  hasDeclarativeClause,
  verifyScheduleQuote,
} from '@resolution/turn-hints/producers/rule-track-preferences';
import { ScheduleWindowSchema } from '@resolution/schedule/types';

describe('rule-track preferences · extractLaborForm', () => {
  it('reads an explicit labor-form intent', () => {
    expect(extractLaborForm('我想找兼职')).toBe('兼职');
    expect(extractLaborForm('要全职的')).toBe('全职');
  });

  it('returns null when the message carries no set-intent', () => {
    expect(extractLaborForm('有什么岗位')).toBeNull();
  });
});

describe('extractSalary', () => {
  it.each([
    ['时薪30以上', '时薪30'],
    ['25元/小时能接受', '25元/小时'],
    ['月薪5000起', '月薪5000'],
  ])('parses %s', (message, expected) => {
    expect(extractSalary(message)).toBe(expected);
  });

  it('accepts a bare range only with a semantic prefix or unit suffix', () => {
    expect(extractSalary('工资5000-6000')).toBe('工资5000-6000');
    expect(extractSalary('5000-6000元')).toBe('5000-6000元');
  });

  it('rejects a bare number range with no salary context（岗位编号/门店号不是薪资）', () => {
    expect(extractSalary('看下 3000-4000 这几个编号')).toBeNull();
  });

  it('returns null without any salary signal', () => {
    expect(extractSalary('我明天有空')).toBeNull();
  });
});

describe('extractPositions', () => {
  it('returns catalog keywords present in the message', () => {
    expect(extractPositions('我想做服务员')).toContain('服务员');
  });

  it('returns an empty list without a keyword', () => {
    expect(extractPositions('随便什么都行')).toEqual([]);
  });
});

describe('extractSchedule', () => {
  it('joins every matched schedule signal, deduped', () => {
    const schedule = extractSchedule('我只能上晚班，不上夜班');
    expect(schedule).toContain('晚班');
    expect(schedule).toContain('不上夜班');
  });

  it('renders a weekly upper bound as 每周最多N天', () => {
    expect(extractSchedule('一周最多能上三天')).toContain('每周最多三天');
  });

  it('picks up an explicit time range', () => {
    expect(extractSchedule('下午2点到6点有空')).toContain('2点到6点');
  });

  it('picks up 下班后 availability', () => {
    expect(extractSchedule('我晚上7点才下班')).toContain('下班后');
  });

  it('returns null when nothing matches', () => {
    expect(extractSchedule('有岗位吗')).toBeNull();
  });
});

describe('extractAvailableWindow（候选人可上班时段，badcase j4kb5ijm）', () => {
  it.each([
    ['有没有晚上6点半到24点', { start: '18:30', end: '24:00' }],
    ['18:30-24:00', { start: '18:30', end: '24:00' }],
    ['我下午5点到10点有空', { start: '17:00', end: '22:00' }],
    ['晚上六点到十点', { start: '18:00', end: '22:00' }],
    ['只能上22:00到次日6点', { start: '22:00', end: '06:00', endDayOffset: 1 }],
    ['晚上10点到次日6点有空', { start: '22:00', end: '06:00', endDayOffset: 1 }],
    ['22:00-06:00', { start: '22:00', end: '06:00', endDayOffset: 1 }],
    ['晚上10点到凌晨6点有空', { start: '22:00', end: '06:00', endDayOffset: 1 }],
    ['早上8点到12点可以', { start: '08:00', end: '12:00' }],
  ])('parses %s', (text, expected) => {
    expect(extractAvailableWindow(text)).toEqual(expected);
    expect(ScheduleWindowSchema.safeParse(extractAvailableWindow(text)).success).toBe(true);
  });

  it.each([
    '24:00到4点',
    '班次：18:00-22:00',
    '我19岁',
    '周一到周五可以',
    '2000-3000元',
    '我5月1号回来',
    '17点半下班，之后都可以',
    '我一周能做2到3天',
    '能做3到4个小时',
    '想找18-22元一小时的兼职',
    '我18到20号有时间',
    '我离你们店大概3到5公里',
    '下午两点到五点要上课，其他时间都行',
  ])('ignores non-window text: %s', (text) => expect(extractAvailableWindow(text)).toBeNull());

  it('folds into the structured constraint and strips quoted job cards', () => {
    expect(extractScheduleConstraintStructured('我晚上6点半到24点有空')).toEqual(
      expect.objectContaining({ availableWindow: { start: '18:30', end: '24:00' } }),
    );
    expect(
      extractScheduleConstraintStructured('[引用 经理：班次 15:00-23:00 可选]\n这个我做不了'),
    ).toBeNull();
  });
});

describe('extractScheduleConstraintStructured', () => {
  it('turns 只能周末 into onlyWeekends', () => {
    expect(extractScheduleConstraintStructured('我只能周末上班')).toMatchObject({
      onlyWeekends: true,
    });
  });

  it('turns 只上晚班 into includeAnyTags', () => {
    expect(extractScheduleConstraintStructured('只上晚班')).toMatchObject({
      includeAnyTags: ['evening'],
    });
  });

  it('does not read 只有X？ availability questions as only-shift constraints', () => {
    // 生产 badcase vvlfn9td：候选人问「只有晚班？」是在问岗位是否只有晚班，不是只做晚班
    // 无任何硬约束时整体返回 null；有其他约束时也不得加入 evening 标签
    expect(extractScheduleConstraintStructured('只有晚班？')?.includeAnyTags ?? null).toBeNull();
    expect(extractScheduleConstraintStructured('只有晚班吗')?.includeAnyTags ?? null).toBeNull();
    expect(
      extractScheduleConstraintStructured('是不是只有周末班？')?.onlyWeekends ?? null,
    ).toBeNull();
    expect(extractSchedule('只有晚班？')).not.toContain('只晚班');
  });

  it('keeps 只有X statements without question markers as constraints', () => {
    expect(extractScheduleConstraintStructured('我只有周末有空')).toMatchObject({
      onlyWeekends: true,
    });
    expect(extractScheduleConstraintStructured('只有晚班？我只能上早班')).toMatchObject({
      includeAnyTags: ['early', 'morning'],
    });
  });

  it.each([
    '有没有晚上6点到10点的班？',
    '有没有晚上6点半到24点',
    '晚上6点到10点可以吗',
    '我只能做早班吗？',
    '能不能只做晚班',
    '周末有没有活',
    '一周最多三天行不行',
  ])('does not turn the inquiry %s into a persistent constraint', (text) => {
    expect(extractScheduleConstraintStructured(text)).toBeNull();
  });

  it('keeps declarative clauses next to an inquiry clause', () => {
    expect(extractScheduleConstraintStructured('我晚上6点到10点有空，有合适的吗？')).toEqual({
      availableWindow: { start: '18:00', end: '22:00' },
    });
    expect(extractScheduleConstraintStructured('我只能做早班，有没有岗位')).toEqual({
      includeAnyTags: ['early', 'morning'],
    });
    expect(extractScheduleConstraintStructured('帮我找黄浦区周六嘛兼职')).toBeNull();
  });

  it.each(['一个月上15个班', '每月上十五个班', '我每个月最多做15天', '我只能做一休一', '月15班', '一个月最多上15天班', '一个月上１５天'])(
    'converts the candidate’s cycle to a weekly cap: %s', (text) => {
      expect(extractScheduleConstraintStructured(text)?.maxDaysPerWeek).toBe(3.5);
    },
  );
  it.each(['周末也能上', '平时和周末都可以', '我不是只能周末', '我不是只能周末上班', '只有周末班吗？', '我只考虑双休工作', '一个月要上15个班吗？'])(
    'does not persist a hard limit from %s', (text) => {
      expect(extractScheduleConstraintStructured(text)).toBeNull();
    },
  );
  it.each(['我只能做周六日', '只有周六日有空', '我只能周末两天上班', '周末才能上班', '平时要上课只能周末上班', '只能周末上班啊', '我只在双休日上班'])('核对排他周末原话 %s', (text) => {
    expect(extractScheduleConstraintStructured(text)?.onlyWeekends).toBe(true);
    expect(verifyScheduleQuote(text, [text], true)).toBe(true);
  });
  it.each([
    ['我没说只能周末上班', false],
    ['我不是说我只能周末上班', false],
    ['我说我只能周末上班', true],
  ] as const)('按原话核对是否确认只能周末上班 %s', (text, expected) => {
    expect(extractScheduleConstraintStructured(text)?.onlyWeekends === true).toBe(expected);
    expect(verifyScheduleQuote('只能周末上班', [text], true)).toBe(expected);
  });
  it.each([['一个月最多上两三天', 0.7], ['一个月最多上一两天', 0.47]])('月天数约数取上界 %s', (text, cap) => {
    expect(extractScheduleConstraintStructured(String(text))?.maxDaysPerWeek).toBe(cap);
  });

  it('turns 只上早班 into includeAnyTags', () => {
    expect(extractScheduleConstraintStructured('只能上早班')).toMatchObject({
      includeAnyTags: ['early', 'morning'],
    });
  });

  it('夜班使用独立night标签，未提及字段不产生撤销值', () => {
    expect(extractScheduleConstraintStructured('只上夜班')).toEqual({ includeAnyTags: ['night'] });
    expect(extractScheduleConstraintStructured('只上晚班')).toEqual({
      includeAnyTags: ['evening'],
    });
  });

  it('reads maxDaysPerWeek from an upper-bound phrasing', () => {
    expect(extractScheduleConstraintStructured('一周最多上四天')).toMatchObject({
      maxDaysPerWeek: 4,
    });
    expect(extractScheduleConstraintStructured('每月最多上15天，每周最多上2天')).toMatchObject({
      maxDaysPerWeek: 2,
    });
    expect(extractScheduleConstraintStructured('工作日不能上班')).toMatchObject({
      onlyWeekends: true,
    });
    expect(
      extractScheduleConstraintStructured('工作日晚上不能上班，白天可以')?.onlyWeekends,
    ).toBeUndefined();
    expect(
      extractScheduleConstraintStructured('工作日下午没空，上午可以')?.onlyWeekends,
    ).toBeUndefined();
  });

  it('returns null when no structured constraint is present（不产出全 null 的空壳）', () => {
    expect(extractScheduleConstraintStructured('我想找兼职')).toBeNull();
  });
});

describe('extractAvailableAfterDate', () => {
  const today = '2026-08-13';

  it('parses a full date after today', () => {
    expect(extractAvailableAfterDate('2026-09-01之后可以上班', today)).toEqual({
      date: '2026-09-01',
      raw: expect.stringContaining('2026-09-01'),
    });
  });

  it('parses 月日 form and keeps it in the current year when still ahead', () => {
    expect(extractAvailableAfterDate('9月1号以后有空', today)?.date).toBe('2026-09-01');
  });

  it('rolls a past 月日 into next year（8月1号已过，说的是明年）', () => {
    expect(extractAvailableAfterDate('8月1号以后有空', today)?.date).toBe('2027-08-01');
  });

  it('parses the dotted form', () => {
    expect(extractAvailableAfterDate('9.5之后开始', today)?.date).toBe('2026-09-05');
  });

  it('rejects an impossible calendar date instead of rolling it over', () => {
    expect(extractAvailableAfterDate('13月45号以后', today)).toBeNull();
  });

  it('ignores a full date that is not after today', () => {
    expect(extractAvailableAfterDate('2026-08-01之后', today)).toBeNull();
  });

  it('returns null without a date cue', () => {
    expect(extractAvailableAfterDate('随时可以', today)).toBeNull();
  });
});

describe('extractLocation', () => {
  it('lifts a city with high confidence and evidence', () => {
    const signals = extractLocation('我在上海');
    expect(signals.city).toMatchObject({ value: '上海', confidence: 'high' });
    expect(signals.city?.evidence).toBeTruthy();
  });

  it('returns empty signals for a message with no geography', () => {
    expect(extractLocation('有兼职吗')).toEqual({ city: null, district: [], location: [] });
  });
});

describe('extractLocation · "XX附近"前缀噪音（09-02 生产核对：3.8% 地点值是整句）', () => {
  it.each([
    ['我住在弘扬广场附近', '弘扬广场'],
    ['就在青龙湖公园附近', '青龙湖公园'],
    ['人在美的财富广场附近有岗吗', '美的财富广场'],
    ['地铁1号线附近有吗', '地铁1号线'],
  ])('%s → 只留地点本体 %s', (message, expected) => {
    const { location } = extractLocation(message);
    expect(location).toContain(expected);
    expect(location.some((item) => /我|住在|人在/u.test(item))).toBe(false);
  });

  it.each([
    '我在这附近',
    '是的这附近',
    '我家在这附近',
    '如果工作合适可以搬去工作地附近',
    '你在帮我看看有没有附近的',
    '的工作不是陈翔公路附近',
  ])('%s 不产地点', (message) => {
    expect(extractLocation(message).location).toEqual([]);
  });

  it('动作前缀归一仍然有效（"帮我找一下"不吃进地点）', () => {
    expect(extractLocation('帮我找一下弘扬广场附近的').location).toContain('弘扬广场');
  });
});

describe('hasDeclarativeClause', () => {
  it.each(['有早班吗', '有没有晚上6点到10点的班？', '班次是固定的还是可以自己选的？'])(
    '全是询问时为 false：%s',
    (message) => expect(hasDeclarativeClause(message)).toBe(false),
  );
  it.each(['时间不限了', '我只做晚班', '我在深圳，想找肯德基的兼职，有早班吗？'])(
    '含陈述子句时为 true：%s',
    (message) => expect(hasDeclarativeClause(message)).toBe(true),
  );
});
