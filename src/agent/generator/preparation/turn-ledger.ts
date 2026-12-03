import { Logger } from '@nestjs/common';
import type { CandidateCollectedField, CandidateFieldKey } from '@resolution/candidate/types';
import type { TurnHints } from '@resolution/turn-hints/turn-hint.types';
import { appendToolVerifiedScheduleClaim } from '@resolution/turn-hints/producers/rule-track';
import type { LaborFormIntentDecision } from '@resolution/labor-form';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { normalizeBrandNameForComparison } from '@resolution/brand/brand-normalize';
import { buildBrandCatalogIndex } from '@resolution/brand/catalog-index';
import { brandMentionKeys, resolveBrandMentionKeys } from '@resolution/brand/brand-matcher';
import { visualJobNames } from '@resolution/signal/visual';
import type { BrandItem } from '@sponge/sponge.types';
import type { BrandResolutionSource } from '@resolution/brand/brand-resolution.types';
import type {
  CityAttestation,
  GeocodeResolvedAnchor,
  TurnFetchedJob,
  TurnLedger,
  TurnLedgerSnapshot,
} from '@shared-types/turn.types';

const logger = new Logger('TurnLedger');

export interface CreateTurnLedgerInput {
  /** 已完成来源装配的标准品牌；省略/null 按未知处理，空集合是有效的无提及结果。 */
  mentionedBrands?: Iterable<string> | null;
  /** 与开轮解析共用的品牌目录。 */
  brandCatalog?: readonly BrandItem[] | null;
  turnHints?: TurnHints | null;
  laborFormIntent?: LaborFormIntentDecision;
  collectedFields?: Partial<Record<CandidateFieldKey, CandidateCollectedField>>;
  geoSignalCities?: Iterable<string>;
  currentFocusJob?: RecommendedJobSummary | null;
}

/** 创建本轮唯一账本实例；内部集合不向消费者暴露可写引用。 */
export function createTurnLedger(input: CreateTurnLedgerInput = {}): TurnLedger {
  const mentionedBrands =
    input.mentionedBrands == null
      ? null
      : new Set(Array.from(input.mentionedBrands, normalizeBrandNameForComparison).filter(Boolean));
  const recordBrandMentions = (
    names: readonly (string | null | undefined)[],
    source: BrandResolutionSource = 'user_text',
  ) => {
    for (const name of names) {
      if (!name?.trim()) continue;
      const keys = input.brandCatalog?.length
        ? resolveBrandMentionKeys(name, source, input.brandCatalog)
        : [normalizeBrandNameForComparison(name)];
      for (const key of keys) if (key) mentionedBrands?.add(key);
    }
  };
  const visualFactSheets: TurnLedgerSnapshot['visual']['factSheets'][number][] = [];
  const imageBrandResolutions: TurnLedgerSnapshot['visual']['brandResolutions'][number][] = [];
  const geocodeAnchors: GeocodeResolvedAnchor[] = [];
  const fetchedJobs: TurnFetchedJob[] = [];
  const currentFocusJob = input.currentFocusJob ? { ...input.currentFocusJob } : null;
  let attestedFocusJob: RecommendedJobSummary | null = null;
  const invalidatedJobIds: number[] = [];
  const collectedFields = Object.freeze({ ...(input.collectedFields ?? {}) });
  const geoSignalCities = new Set(input.geoSignalCities ?? []);
  let cityAttestation: CityAttestation | undefined;
  let lastQuery: TurnLedgerSnapshot['jobs']['lastQuery'];
  let scheduleConstraint: TurnLedgerSnapshot['jobs']['scheduleConstraint'];
  const collectionAnswers: NonNullable<TurnLedgerSnapshot['jobs']['collectionAnswers']>[number][] =
    [];

  const ledger: TurnLedger = {
    lookupBrandName(brandId) {
      return input.brandCatalog?.length
        ? buildBrandCatalogIndex(input.brandCatalog).byBrandId.get(brandId)?.name
        : undefined;
    },
    get mentionedBrands() {
      return mentionedBrands;
    },
    recordMentionedBrands(texts) {
      recordBrandMentions(texts);
    },
    visual: {
      get factSheets() {
        return visualFactSheets;
      },
      get brandResolutions() {
        return imageBrandResolutions;
      },
    },
    geo: {
      get anchors() {
        return geocodeAnchors;
      },
      get cityAttestation() {
        return cityAttestation;
      },
      signalCities: geoSignalCities,
    },
    jobs: {
      get fetchedJobs() {
        return fetchedJobs;
      },
      currentFocusJob,
      get attestedFocusJob() {
        return attestedFocusJob;
      },
      get lastQuery() {
        return lastQuery;
      },
      get invalidatedJobIds() {
        return invalidatedJobIds;
      },
      get scheduleConstraint() {
        return scheduleConstraint;
      },
      get collectionAnswers() {
        return collectionAnswers.map((answer) => ({ ...answer }));
      },
      bookingSucceeded: undefined,
      postBookingGroupInvite: undefined,
      collectionReadyJobId: undefined,
      jobListExecuted: false,
    },
    facts: {
      turnHints: input.turnHints ?? null,
      laborFormIntent: input.laborFormIntent ?? { kind: 'ignore' },
      collectedFields,
    },
    recordVisualFacts(sheet, meta) {
      visualFactSheets.push({ messageId: meta.messageId, sheet });
      if (input.brandCatalog?.length) {
        recordBrandMentions(visualJobNames(sheet), 'image_description');
      }
    },
    recordImageBrands(resolutions, meta) {
      imageBrandResolutions.push({ messageId: meta.messageId, resolutions: [...resolutions] });
      for (const key of brandMentionKeys(resolutions)) mentionedBrands?.add(key);
    },
    recordGeoResolution(input) {
      ledger.recordGeocodeAnchor({
        longitude: input.longitude,
        latitude: input.latitude,
        areaLevelQuery: input.areaLevelQuery,
        areaName: input.areaName,
        ...(input.referenceText ? { referenceText: input.referenceText } : {}),
        city: input.city,
      });
      const city = input.city?.trim();
      if (!city) return;
      ledger.recordCityAttestation({
        city,
        district: input.district?.trim() || null,
        evidence: input.evidence ?? city,
        source: input.source,
        ...(input.nationwideSearch !== undefined
          ? { nationwideSearch: input.nationwideSearch }
          : {}),
      });
    },
    recordGeocodeAnchor(anchor) {
      geocodeAnchors.push({ ...anchor });
    },
    recordCityAttestation(attestation) {
      // 证据强度优先级：真实位置（定位分享）强于文本查询解析（geocode）。
      // 同源异城维持 last-write-wins；异源且城市相同也照常覆盖（只是刷新 evidence）。
      if (
        cityAttestation &&
        cityAttestation.source === 'location_share' &&
        attestation.source === 'geocode_unique' &&
        cityAttestation.city !== attestation.city
      ) {
        logger.warn(
          `[ledger] 同轮城市确权冲突，保留定位分享城市: kept=${cityAttestation.city}, ` +
            `suppressed=${attestation.city}（${attestation.evidence}）`,
        );
        return;
      }
      cityAttestation = { ...attestation };
    },
    recordFetchedJobs(jobs) {
      fetchedJobs.splice(0, fetchedJobs.length, ...jobs);
      recordBrandMentions(jobs.flatMap((job) => [job.brandName, job.jobName]));
    },
    recordJobListQuery(query) {
      lastQuery = { ...query };
    },
    recordScheduleConstraint(constraint) {
      scheduleConstraint = structuredClone(constraint);
    },
    recordCollectionAnswers(jobId, answers) {
      const kept = collectionAnswers.filter((answer) => answer.jobId !== jobId);
      collectionAnswers.splice(
        0,
        collectionAnswers.length,
        ...kept,
        ...answers.filter((answer) => answer.jobId === jobId).map((answer) => ({ ...answer })),
      );
    },
    markJobInvalidated(jobId) {
      if (!invalidatedJobIds.includes(jobId)) invalidatedJobIds.push(jobId);
    },
    recordAttestedFocusJob(job) {
      attestedFocusJob = { ...job };
    },
    drain() {
      return {
        mentionedBrands: mentionedBrands ? new Set(mentionedBrands) : null,
        visual: {
          factSheets: [...visualFactSheets],
          brandResolutions: imageBrandResolutions.map((entry) => ({
            messageId: entry.messageId,
            resolutions: [...entry.resolutions],
          })),
        },
        geo: {
          anchors: geocodeAnchors.map((anchor) => ({ ...anchor })),
          cityAttestation: cityAttestation ? { ...cityAttestation } : undefined,
          signalCities: new Set(geoSignalCities),
        },
        jobs: {
          fetchedJobs: [...fetchedJobs],
          currentFocusJob: ledger.jobs.currentFocusJob ? { ...ledger.jobs.currentFocusJob } : null,
          attestedFocusJob: attestedFocusJob ? { ...attestedFocusJob } : null,
          lastQuery: lastQuery && { ...lastQuery },
          invalidatedJobIds: [...invalidatedJobIds],
          bookingSucceeded: ledger.jobs.bookingSucceeded,
          ...(ledger.jobs.confirmedBookingJobIds === undefined
            ? {}
            : { confirmedBookingJobIds: [...ledger.jobs.confirmedBookingJobIds] }),
          ...(ledger.jobs.postBookingGroupInvite === undefined
            ? {}
            : { postBookingGroupInvite: { ...ledger.jobs.postBookingGroupInvite } }),
          ...(ledger.jobs.collectionReadyJobId === undefined
            ? {}
            : { collectionReadyJobId: ledger.jobs.collectionReadyJobId }),
          jobListExecuted: ledger.jobs.jobListExecuted,
          collectionAnswers: collectionAnswers.map((answer) => ({ ...answer })),
          ...(scheduleConstraint === undefined
            ? {}
            : { scheduleConstraint: structuredClone(scheduleConstraint) }),
          ...(ledger.jobs.resolvedWorkOrderId === undefined
            ? {}
            : { resolvedWorkOrderId: ledger.jobs.resolvedWorkOrderId }),
          ...(ledger.jobs.resolvedJobId === undefined
            ? {}
            : { resolvedJobId: ledger.jobs.resolvedJobId }),
        },
        facts: {
          // 回合内 facts.turnHints 保持 prep 判定；交档快照另附工具已核验的班次条件，
          // 仅在抽取给出的变更未通过核验、或抽取失败且本轮不全是询问时由 memory 兜底落盘。
          turnHints: appendToolVerifiedScheduleClaim(ledger.facts.turnHints, scheduleConstraint),
          laborFormIntent: ledger.facts.laborFormIntent,
          collectedFields,
        },
      };
    },
  };
  return ledger;
}
