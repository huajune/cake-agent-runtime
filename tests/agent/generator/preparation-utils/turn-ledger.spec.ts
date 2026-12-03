import {
  resolveEffectiveActiveBookingJobIds,
  resolveEffectiveBookingWorkOrders,
  resolveEffectiveOwnedBookings,
  resolveEffectiveFocusJob,
} from '@tools/shared/turn-job-context';
import { buildToolContext } from '@agent/generator/preparation/tool-context.builder';
import { resolveBrands } from '@resolution/brand/brand-matcher';
import type { BrandItem } from '@sponge/sponge.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { finalizeVisualFactSheet } from '@resolution/signal/visual';
import { createToolContext, mergeToolContext } from '../../../helpers/tool-context.fixture';
import { createTurnLedger } from '@agent/generator/preparation/turn-ledger';
import { splitToolVerifiedScheduleClaim } from '@resolution/turn-hints/producers/rule-track';
import { testTurnHint, testTurnHints } from '../../../helpers/turn-hints.fixture';

it('工具的动态预约视图和岗位 ID 出处同步变化', () => {
  const seed = createToolContext();
  const ctx = buildToolContext({ ...seed, turnStartRecalledJobIds: [] } as never, seed.ledger);
  seed.ledger.recordConfirmedBooking({ jobId: 20, workOrderId: 33, ownedByCandidate: true });
  seed.ledger.recordConfirmedBooking({ jobId: 30, workOrderId: 44, ownedByCandidate: false });
  expect(ctx.archive.activeBookingJobIds).toEqual(seed.archive.activeBookingJobIds);
  expect(resolveEffectiveActiveBookingJobIds(ctx)).toEqual([20]);
  expect(ctx.archive.recalledJobIds).toEqual([20]);
  expect(ctx.archive.isRecalledJobId?.(20)).toBe(true);
  expect(ctx.archive.isRecalledJobId?.(30)).toBe(false);
  expect(ctx.archive.bookingWorkOrders).toEqual(seed.archive.bookingWorkOrders);
  expect(resolveEffectiveBookingWorkOrders(ctx)).toEqual([
    expect.objectContaining({ jobId: 30, workOrderId: 44, ownedByCandidate: false }),
    expect.objectContaining({ jobId: 20, workOrderId: 33, ownedByCandidate: true }),
  ]);
  expect(resolveEffectiveOwnedBookings(ctx)).toEqual([
    expect.objectContaining({ jobId: 20, workOrderId: 33 }),
  ]);
});

it('开轮工单明确属于他人时，同号回执不能恢复本人岗位或可操作工单', () => {
  const ctx = createToolContext({ archive: { bookingWorkOrders: [
    { workOrderId: 33, jobId: 20, source: 'out_of_band', ownedByCandidate: false },
  ] } });
  ctx.ledger.recordConfirmedBooking({ jobId: 20, workOrderId: 33, ownedByCandidate: true });
  expect(resolveEffectiveActiveBookingJobIds(ctx)).toEqual([]);
  expect(resolveEffectiveBookingWorkOrders(ctx)).toEqual(ctx.archive.bookingWorkOrders);
});

it('预检改变工具生效焦点，开轮快照仍可追溯', () => {
  const first = { jobId: 1 } as RecommendedJobSummary;
  const next = { jobId: 2 } as RecommendedJobSummary;
  const seed = createToolContext({ ledger: { jobs: { currentFocusJob: first } } });
  const ctx = buildToolContext({ ...seed, turnStartRecalledJobIds: [] } as never, seed.ledger);
  expect(resolveEffectiveFocusJob(ctx)).toEqual(first);
  seed.ledger.recordAttestedFocusJob(next);
  expect(resolveEffectiveFocusJob(ctx)).toEqual(next);
  expect(ctx.ledger.jobs.currentFocusJob).toEqual(first);
});

it('本人预约按真实工单补全，代报不成为本人城市或预约，导出后独立', () => {
  const ledger = createTurnLedger();
  ledger.recordConfirmedBooking({ jobId: 1, storeCity: '杭州', ownedByCandidate: true });
  ledger.recordConfirmedBooking({
    jobId: 1,
    workOrderId: 10,
    brandName: '品牌',
    ownedByCandidate: true,
  });
  ledger.recordConfirmedBooking({
    jobId: 2,
    workOrderId: 20,
    storeCity: '上海',
    ownedByCandidate: false,
  });
  const snapshot = ledger.drain();
  expect(snapshot.jobs.confirmedBookings).toHaveLength(2);
  expect(snapshot.jobs.confirmedBookings).toContainEqual(
    expect.objectContaining({ jobId: 1, workOrderId: 10, storeCity: '杭州', brandName: '品牌' }),
  );
  expect(ledger.jobs.confirmedBookingJobIds).toEqual([1]);
  expect(ledger.geo.cityAttestation).toBeUndefined();
  ledger.recordConfirmedBooking({
    jobId: 1,
    workOrderId: 10,
    storeCity: '苏州',
    ownedByCandidate: true,
  });
  expect(snapshot.jobs.confirmedBookings.find((entry) => entry.ownedByCandidate)?.storeCity).toBe(
    '杭州',
  );
});

it('同岗位的不同外部工单分别保留，无单号的回执不能任意指向其中一张', () => {
  const ledger = createTurnLedger();
  ledger.recordConfirmedBooking({ jobId: 1, workOrderId: 10, ownedByCandidate: true });
  ledger.recordConfirmedBooking({ jobId: 1, workOrderId: 11, ownedByCandidate: true });
  ledger.recordConfirmedBooking({ jobId: 1, ownedByCandidate: true, storeCity: '杭州' });
  expect(ledger.jobs.confirmedBookings).toMatchObject([
    { storeCity: '杭州', workOrderId: undefined },
    { workOrderId: 11 },
    { workOrderId: 10 },
  ]);
  expect(ledger.jobs.confirmedBookingJobIds).toEqual([1]);
});

it('同岗位同行人的无号结果不能补入本人工单，冲突的真实工单号不能复用他人城市', () => {
  const ledger = createTurnLedger();
  ledger.recordConfirmedBooking({ jobId: 1, ownedByCandidate: false, storeCity: '杭州' });
  ledger.recordConfirmedBooking({ jobId: 1, workOrderId: 10, ownedByCandidate: true });
  expect(ledger.jobs.confirmedBookings[0].storeCity).toBeUndefined();
  ledger.recordConfirmedBooking({ jobId: 1, workOrderId: 10, ownedByCandidate: false });
  ledger.recordConfirmedBooking({ jobId: 1, workOrderId: 10, ownedByCandidate: true });
  expect(ledger.jobs.confirmedBookingJobIds).toEqual([]);
  expect(ledger.jobs.confirmedBookings.filter((entry) => entry.workOrderId === 10)).toHaveLength(1);
});

it('同一条图片改写后只保留最新的品牌信号，已导出快照保持原品牌', () => {
  const catalog = [
    { name: '星巴克', aliases: [] },
    { name: '麦当劳', aliases: [] },
  ];
  const ledger = createTurnLedger({ brandCatalog: catalog });
  ledger.recordVisualFacts(
    finalizeVisualFactSheet(
      { kind: 'job_posting', fields: [{ key: 'brand', value: '星巴克' }] },
      '星巴克招人',
    ),
    {
      messageId: 'image',
    },
  );
  const first = ledger.drain();
  ledger.recordVisualFacts(
    finalizeVisualFactSheet(
      { kind: 'job_posting', fields: [{ key: 'brand', value: '麦当劳' }] },
      '麦当劳招人',
    ),
    {
      messageId: 'image',
    },
  );
  expect(ledger.currentCandidateBrand?.canonicalName).toBe('麦当劳');
  expect(ledger.visual.brandResolutions).toHaveLength(1);
  expect(first.currentCandidateBrand?.canonicalName).toBe('星巴克');
  expect(first.visual.brandResolutions[0].resolutions[0].canonicalName).toBe('星巴克');
});

describe('createTurnLedger — geo 双记录（议题 4）', () => {
  const locationShare = {
    longitude: 121.4,
    latitude: 31.2,
    areaLevelQuery: false,
    areaName: null,
    city: '上海市',
    district: '徐汇区',
    evidence: '定位分享逆解析：上海市徐汇区田林路',
    source: 'location_share' as const,
  };

  const geocodeUnique = (city: string) => ({
    longitude: 116.4,
    latitude: 39.9,
    areaLevelQuery: true,
    areaName: '朝阳区',
    city,
    district: '朝阳区',
    evidence: `geocode 唯一解析：${city}朝阳区`,
    source: 'geocode_unique' as const,
  });

  // 4-1：一次调用同时完成两个投影，调用方不再各自维护"先 anchor 后 attestation"。
  it('records the anchor and the city attestation from one call', () => {
    const ledger = createTurnLedger();

    ledger.recordGeoResolution(locationShare);

    expect(ledger.geo.anchors).toEqual([
      {
        longitude: 121.4,
        latitude: 31.2,
        areaLevelQuery: false,
        areaName: null,
        city: '上海市',
      },
    ]);
    expect(ledger.geo.cityAttestation).toEqual({
      city: '上海市',
      district: '徐汇区',
      evidence: '定位分享逆解析：上海市徐汇区田林路',
      source: 'location_share',
    });
  });

  // 4-1 的不变式：坐标有效但 city 为空 → 只记 anchor，不产生 attestation。
  it('keeps the anchor but skips the attestation when the city is empty', () => {
    const ledger = createTurnLedger();

    ledger.recordGeoResolution({ ...geocodeUnique(''), city: '   ' });

    expect(ledger.geo.anchors).toHaveLength(1);
    expect(ledger.geo.cityAttestation).toBeUndefined();
  });

  // 4-2：location_share（人在哪）强于 geocode_unique（查了哪），不由时序定胜负。
  it('keeps the location-share city when a later geocode resolves a different city', () => {
    const ledger = createTurnLedger();

    ledger.recordGeoResolution(locationShare);
    ledger.recordGeoResolution(geocodeUnique('北京市'));

    expect(ledger.geo.cityAttestation).toMatchObject({
      city: '上海市',
      source: 'location_share',
    });
    // anchor 是轮内工作集，两次解析都要留下（距离精度判定要用）
    expect(ledger.geo.anchors).toHaveLength(2);
  });

  it.each([false, true])(
    '同城查询保留定位分享的原始出处，后续异城查询只追加坐标（全国搜索 %s）',
    (nationwideSearch) => {
      const ledger = createTurnLedger();

      ledger.recordGeoResolution(locationShare);
      ledger.recordGeoResolution({ ...geocodeUnique('上海市'), nationwideSearch });
      ledger.recordGeoResolution(geocodeUnique('北京市'));

      expect(ledger.geo.cityAttestation).toMatchObject({
        city: '上海市',
        district: locationShare.district,
        evidence: locationShare.evidence,
        source: 'location_share',
      });
      expect(ledger.geo.anchors.map((anchor) => anchor.city)).toEqual([
        '上海市',
        '上海市',
        '北京市',
      ]);
    },
  );

  it('城市已由限定查询确权后，全国唯一 POI 保留查岗坐标和已有城市证据', () => {
    const ledger = createTurnLedger();
    ledger.recordGeoResolution(geocodeUnique('天津市'));
    ledger.recordGeoResolution({ ...geocodeUnique('北京市'), nationwideSearch: true });

    expect(ledger.drain().geo.cityAttestation).toMatchObject({ city: '天津市' });
    expect(ledger.geo.anchors.at(-1)).toMatchObject({ city: '北京市' });
  });

  it('keeps last-write-wins for two geocode resolutions of different cities', () => {
    const ledger = createTurnLedger();

    ledger.recordGeoResolution(geocodeUnique('北京市'));
    ledger.recordGeoResolution(geocodeUnique('天津市'));

    expect(ledger.geo.cityAttestation).toMatchObject({
      city: '天津市',
      source: 'geocode_unique',
    });
  });

  it('lets a location share override an earlier geocode city', () => {
    const ledger = createTurnLedger();

    ledger.recordGeoResolution(geocodeUnique('北京市'));
    ledger.recordGeoResolution(locationShare);

    expect(ledger.geo.cityAttestation).toMatchObject({
      city: '上海市',
      source: 'location_share',
    });
  });
});

const catalog: BrandItem[] = [
  { id: 1, name: '肯德基', aliases: ['KFC'] },
  { id: 2, name: '麦当劳', aliases: ['金拱门'] },
  { id: 3, name: 'M Stand', aliases: ['mstand'] },
  { id: 4, name: '瑞幸咖啡', aliases: ['瑞幸'] },
  { id: 5, name: '小龙坎', aliases: ['小龙'] },
  { id: 6, name: '小龙翻大江', aliases: ['小龙'] },
  { id: 7, name: '全家', aliases: [] },
];

function job(brandName: string, jobId = 1): RecommendedJobSummary {
  return { jobId, brandName } as RecommendedJobSummary;
}

describe('attested focus job recorded by precheck', () => {
  it('调用方与导出快照不能改写账本中的最低班长', () => {
    const job = {
      jobId: 71,
      flexibleShiftWindow: { startMinute: 480, endMinute: 1200, minimumMinutes: 240 },
    } as RecommendedJobSummary;
    const ledger = createTurnLedger({ currentFocusJob: job });
    ledger.recordFetchedJobs([job]);
    ledger.recordAttestedFocusJob(job);
    job.flexibleShiftWindow.minimumMinutes = 60;
    const snapshot = ledger.drain();
    snapshot.jobs.fetchedJobs[0].flexibleShiftWindow.minimumMinutes = 90;
    snapshot.jobs.attestedFocusJob.flexibleShiftWindow.minimumMinutes = 90;
    expect(ledger.jobs.fetchedJobs[0].flexibleShiftWindow.minimumMinutes).toBe(240);
    expect(ledger.jobs.currentFocusJob.flexibleShiftWindow.minimumMinutes).toBe(240);
    expect(ledger.jobs.attestedFocusJob.flexibleShiftWindow.minimumMinutes).toBe(240);
  });

  const summary = (jobId: number): RecommendedJobSummary => ({
    jobId,
    brandName: '奥乐齐',
    jobName: `奥乐齐-${jobId}-补货`,
    storeName: `门店${jobId}`,
    cityName: '上海',
    regionName: '闵行区',
    laborForm: '兼职',
    salaryDesc: null,
    jobCategoryName: '补货',
  });

  it('defaults to null and keeps the last precheck job when recorded repeatedly', () => {
    const ledger = createTurnLedger();
    expect(ledger.jobs.attestedFocusJob).toBeNull();
    expect(ledger.drain().jobs.attestedFocusJob).toBeNull();

    ledger.recordAttestedFocusJob(summary(520437));
    ledger.recordAttestedFocusJob(summary(523254));

    expect(ledger.jobs.attestedFocusJob?.jobId).toBe(523254);
    const snapshot = ledger.drain();
    expect(snapshot.jobs.attestedFocusJob).toEqual(summary(523254));
    // 快照是拷贝：后续登记不得改写已交档的快照。
    ledger.recordAttestedFocusJob(summary(1));
    expect(snapshot.jobs.attestedFocusJob?.jobId).toBe(523254);
  });

  it('does not touch the prep-time currentFocusJob', () => {
    const ledger = createTurnLedger({ currentFocusJob: summary(520437) });
    ledger.recordAttestedFocusJob(summary(523254));
    expect(ledger.jobs.currentFocusJob?.jobId).toBe(520437);
    expect(ledger.drain().jobs.currentFocusJob?.jobId).toBe(520437);
  });
});

describe('mentioned brands accumulated by the ledger', () => {
  it('normalizes returned aliases and retains earlier brands when latest jobs are replaced', () => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    ledger.recordFetchedJobs([job('KFC', 1)]);
    const firstSnapshot = ledger.drain();
    ledger.recordFetchedJobs([job('麦当劳', 2)]);
    expect(ledger.jobs.fetchedJobs).toEqual([job('麦当劳', 2)]);
    expect(ledger.mentionedBrands).toEqual(new Set(['肯德基', '麦当劳']));
    expect(firstSnapshot.mentionedBrands).toEqual(new Set(['肯德基']));
  });

  it('accumulates image resolutions including negative and ambiguous mentions', () => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    const resolutions = [
      ...resolveBrands('不要肯德基', 'image_description', catalog),
      ...resolveBrands('小龙', 'image_description', catalog),
    ];
    ledger.recordVisualFacts(
      finalizeVisualFactSheet(
        {
          kind: 'job_posting',
          fields: [
            { key: 'job_title', value: '不要肯德基' },
            { key: 'brand', value: '小龙' },
          ],
        },
        '岗位',
      ),
      { messageId: 'image-1' },
    );
    expect(ledger.mentionedBrands).toEqual(new Set(['肯德基', '小龙坎', '小龙翻大江']));
    expect(ledger.visual.brandResolutions[0].resolutions).toEqual(resolutions);
  });

  it('finds a returned brand in jobName when brandName is absent', () => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    ledger.recordFetchedJobs([{ ...job(null), jobName: '肯德基-中心店-店员' }]);
    expect(ledger.mentionedBrands).toEqual(new Set(['肯德基']));
  });

  it('以消息 ID 保留同正文的不同图片，重写同 ID 只更新一个增量', () => {
    const content = '[图片消息] 招聘海报';
    const first = finalizeVisualFactSheet(
      { kind: 'job_posting', fields: [{ key: 'brand', value: '麦当劳' }] },
      content,
    );
    const other = finalizeVisualFactSheet(
      { kind: 'job_posting', fields: [{ key: 'brand', value: '星巴克' }] },
      content,
    );
    const ledger = createTurnLedger({
      initialVisualFacts: [
        { messageId: 'first', content, sheet: first },
        { messageId: 'other', content, sheet: other },
      ],
    });
    expect(ledger.visual.factSheets).toEqual([]);
    expect(ledger.visual.allSheets).toEqual([first, other]);
    expect(ledger.visual.sheetsByContent.get(content)).toBeNull();
    const snapshot = ledger.drain();
    const updated = { ...other, rawDescription: '[图片消息] 星巴克岗位' };
    ledger.recordVisualFacts(updated, { messageId: 'other', content: updated.rawDescription });
    ledger.recordVisualFacts(updated, { messageId: 'other', content: updated.rawDescription });
    expect(ledger.visual.allSheets).toEqual([first, updated]);
    expect(ledger.visual.sheetsByContent.get(content)).toEqual(first);
    expect(ledger.visual.byMessageId.get('other')?.sheet).toEqual(updated);
    expect(ledger.visual.factSheets.map((entry) => entry.messageId)).toEqual(['other']);
    expect(snapshot.visual.byMessageId.get('other')?.sheet).toEqual(other);
    expect(snapshot.visual.sheetsByContent.get(content)).toBeNull();
    expect(snapshot.visual.factSheets).toEqual([]);
  });

  it('records current visual facts from either image or resume producers', () => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    ledger.recordVisualFacts(
      finalizeVisualFactSheet({ kind: 'resume', fields: [] }, '以前在肯德基工作'),
      { messageId: 'resume-1' },
    );
    expect(ledger.mentionedBrands).toEqual(new Set(['肯德基']));
  });

  it('登记岗位标题的品牌，发布方名称不能为查岗品牌提供出处', () => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    ledger.recordVisualFacts(
      finalizeVisualFactSheet(
        {
          kind: 'job_posting',
          fields: [
            { key: 'job_title', value: '肯德基兼职' },
            { key: 'publisher', value: '麦当劳' },
          ],
        },
        '发布方麦当劳，招聘标题为肯德基兼职',
      ),
      { messageId: 'posting-1' },
    );
    expect(ledger.mentionedBrands).toEqual(new Set(['肯德基']));
  });

  it.each([
    ['品牌 ID：1，发布方：麦当劳，工单号：3', ['肯德基']],
    ['普通编号：1，发布方：麦当劳，品牌 ID：10000000000', []],
  ] as const)('仅由带标签的品牌编号给目录品牌提供截图出处 %s', (description, expected) => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    ledger.recordVisualFacts(
      finalizeVisualFactSheet(
        { kind: 'job_posting', fields: [{ key: 'publisher', value: '麦当劳' }] },
        description,
      ),
      { messageId: 'posting-id' },
    );
    expect(ledger.mentionedBrands).toEqual(new Set(expected));
  });

  it('兼容没有岗位标题槽的旧招聘图，只使用带岗位名称标签的原文', () => {
    const ledger = createTurnLedger({ mentionedBrands: [], brandCatalog: catalog });
    ledger.recordVisualFacts(
      finalizeVisualFactSheet(
        { kind: 'job_posting', fields: [] },
        '发布方：麦当劳；岗位名称：肯德基兼职',
      ),
      { messageId: 'legacy-posting' },
    );
    expect(ledger.mentionedBrands).toEqual(new Set(['肯德基']));
  });

  it('accumulates newly recalled business text through the shared directory matcher', () => {
    const context = createToolContext({
      ledger: { mentionedBrands: new Set(), brandCatalog: catalog },
    });
    context.ledger.recordMentionedBrands(['历史摘要：之前在KFC上班，后来去了全家']);
    expect(context.ledger.mentionedBrands).toEqual(new Set(['肯德基', '全家']));
  });

  it('keeps an incomplete seed unknown after a successful tool result', () => {
    const ledger = createTurnLedger({ mentionedBrands: null, brandCatalog: catalog });
    ledger.recordFetchedJobs([job('KFC')]);
    expect(ledger.mentionedBrands).toBeNull();
    expect(ledger.drain().mentionedBrands).toBeNull();
  });

  it('preserves null versus empty sets in tool context overrides and merges', () => {
    const original = createToolContext({ ledger: { mentionedBrands: new Set(['肯德基']) } });
    expect(
      mergeToolContext(original, { ledger: { mentionedBrands: null } }).ledger.mentionedBrands,
    ).toBeNull();
    expect(
      mergeToolContext(original, { ledger: { mentionedBrands: new Set() } }).ledger.mentionedBrands,
    ).toEqual(new Set());
    expect(
      mergeToolContext(original, { ledger: { jobs: { jobListExecuted: true } } }).ledger
        .mentionedBrands,
    ).toEqual(new Set(['肯德基']));
  });
});

describe('createTurnLedger — 工具核验的班次条件随轮末快照交档', () => {
  it('drain 把已核验班次条件附进轮末 claim 流，回合内 turnHints 保持 prep 判定', () => {
    const turnHints = testTurnHints(testTurnHint('preferences.city', '上海', '城市识别：上海'));
    const ledger = createTurnLedger({ turnHints });

    ledger.recordScheduleConstraint({ availableWindow: null, maxDaysPerWeek: 2 });

    expect(ledger.facts.turnHints).toBe(turnHints);
    const { ruleHints, toolVerifiedSchedule } = splitToolVerifiedScheduleClaim(
      ledger.drain().facts.turnHints,
    );
    expect(ruleHints?.claims).toEqual(turnHints.claims);
    expect(toolVerifiedSchedule).toEqual({ availableWindow: null, maxDaysPerWeek: 2 });
  });

  it('没有 prep 线索时也能单独交档工具核验的班次条件', () => {
    const ledger = createTurnLedger();
    ledger.recordScheduleConstraint({ excludeTags: ['night'] });

    const { ruleHints, toolVerifiedSchedule } = splitToolVerifiedScheduleClaim(
      ledger.drain().facts.turnHints,
    );
    expect(ruleHints).toBeNull();
    expect(toolVerifiedSchedule).toEqual({ excludeTags: ['night'] });
  });

  it('未登记班次条件时 claim 流原样交档', () => {
    const turnHints = testTurnHints(testTurnHint('preferences.city', '上海', '城市识别：上海'));
    const ledger = createTurnLedger({ turnHints });

    expect(ledger.drain().facts.turnHints).toBe(turnHints);
  });
});
