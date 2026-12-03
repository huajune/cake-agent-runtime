import { Logger } from '@nestjs/common';
import type { ToolArchiveContext } from '@shared-types/tool.types';
import { resolveBookingFocusJob } from '@tools/shared/turn-job-context';
import type { CandidateCollectedField, CandidateFieldKey } from '@resolution/candidate/types';
import type { TurnHints } from '@resolution/turn-hints/turn-hint.types';
import { appendToolVerifiedScheduleClaim } from '@resolution/turn-hints/producers/rule-track';
import type { LaborFormIntentDecision } from '@resolution/labor-form';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { normalizeBrandNameForComparison } from '@resolution/brand/brand-normalize';
import { buildBrandCatalogIndex } from '@resolution/brand/catalog-index';
import { resolveBrandMentionKeys, resolveVisualBrands } from '@resolution/brand/brand-matcher';
import { buildVisualSheetIndex } from '@resolution/signal/self-report';
import { adjudicateBrandState, EMPTY_BRAND_STATE } from '@resolution/brand/state-policy';
import { visualJobNames, type VisualFactEntry } from '@resolution/signal/visual';
import { EMOTION_MESSAGE_PREFIX } from '@resolution/signal/markers';
import type { BrandItem } from '@sponge/sponge.types';
import type {
  BrandResolution,
  BrandResolutionSource,
} from '@resolution/brand/brand-resolution.types';
import type {
  CityAttestation,
  GeocodeResolvedAnchor,
  TurnFetchedJob,
  TurnLedger,
  TurnLedgerSnapshot,
} from '@shared-types/turn.types';

const logger = new Logger('TurnLedger');

export interface CreateTurnLedgerInput {
  candidateBrandSignals?: readonly BrandResolution[];
  initialVisualFacts?: readonly VisualFactEntry[];
  /** 本轮输入带来的图片 ID，只在这些图片上恢复已保存的品牌来源。 */
  imageMessageIds?: readonly string[];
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
export function createTurnLedger(
  input: CreateTurnLedgerInput = {},
  archive: Pick<ToolArchiveContext, 'bookingWorkOrders'> = {},
): TurnLedger {
  const mentionedBrands =
    input.mentionedBrands == null
      ? null
      : new Set(Array.from(input.mentionedBrands, normalizeBrandNameForComparison).filter(Boolean));
  const collectBrandMentions = (
    target: Set<string> | null,
    names: readonly (string | null | undefined)[],
    source: BrandResolutionSource = 'user_text',
  ) => {
    if (!target) return;
    for (const name of names) {
      if (!name?.trim()) continue;
      const keys = input.brandCatalog?.length
        ? resolveBrandMentionKeys(name, source, input.brandCatalog)
        : [normalizeBrandNameForComparison(name)];
      for (const key of keys) if (key) target.add(key);
    }
  };
  const visualById = new Map(
    (input.initialVisualFacts ?? []).map((entry) => [entry.messageId, entry]),
  );
  const writtenVisualIds = new Set<string>();
  const confirmedBookings: Array<TurnLedgerSnapshot['jobs']['confirmedBookings'][number]> = [];
  let bookingSucceeded: boolean | undefined;
  let postBookingGroupInvite: TurnLedgerSnapshot['jobs']['postBookingGroupInvite'];
  let collectionReadyJobId: number | undefined;
  let jobListExecuted = false;
  let resolvedWorkOrder: { workOrderId: number; jobId?: number } | undefined;
  const currentImageIds = new Set(input.imageMessageIds);
  const candidateBrandSignals = (input.candidateBrandSignals ?? []).filter(
    (signal) => !signal.historyContext,
  );
  const geocodeAnchors: GeocodeResolvedAnchor[] = [];
  const fetchedJobs: TurnFetchedJob[] = [];
  const currentFocusJob = structuredClone(input.currentFocusJob ?? null);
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
    get currentCandidateBrand() {
      const signals = [
        ...candidateBrandSignals,
        ...ledger.visual.brandResolutions.flatMap((entry) =>
          entry.resolutions.filter((signal) => !signal.historyContext),
        ),
      ];
      return adjudicateBrandState(EMPTY_BRAND_STATE, signals).currentBrand;
    },
    get mentionedBrands() {
      if (!mentionedBrands) return null;
      const mentions = new Set(mentionedBrands);
      if (input.brandCatalog?.length) {
        for (const { sheet } of visualById.values()) {
          collectBrandMentions(mentions, visualJobNames(sheet), 'image_description');
        }
      }
      return mentions;
    },
    recordMentionedBrands(texts) {
      collectBrandMentions(mentionedBrands, texts);
    },
    visual: {
      byMessageId: visualById,
      get sheetsByContent() {
        return buildVisualSheetIndex(visualById.values());
      },
      get allSheets() {
        return Array.from(visualById.values(), (entry) => entry.sheet);
      },
      get factSheets() {
        return Array.from(writtenVisualIds, (id) => visualById.get(id)!);
      },
      get brandResolutions() {
        const catalog = input.brandCatalog;
        if (!catalog?.length) return [];
        return Array.from(new Set([...currentImageIds, ...writtenVisualIds])).flatMap(
          (messageId) => {
            const entry = visualById.get(messageId);
            if (!entry || entry.content?.startsWith(EMOTION_MESSAGE_PREFIX)) return [];
            const { sheet } = entry;
            const posting = !sheet.degraded && sheet.kind === 'job_posting';
            // 开轮只恢复本批次明确关联的岗位图；其他可见截图留给同轮工具按需读取。
            if (!writtenVisualIds.has(messageId) && !posting) return [];
            const resolutions = resolveVisualBrands(sheet, catalog);
            return resolutions.length ? [{ messageId, resolutions }] : [];
          },
        );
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
      get currentFocusJob() {
        return currentFocusJob ?? resolveBookingFocusJob({ archive, ledger });
      },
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
      get confirmedBookings() {
        return confirmedBookings;
      },
      get confirmedBookingJobIds() {
        return [
          ...new Set(
            confirmedBookings.flatMap((b) =>
              b.ownedByCandidate && b.jobId != null ? [b.jobId] : [],
            ),
          ),
        ];
      },
      get bookingSucceeded() {
        return bookingSucceeded;
      },
      get postBookingGroupInvite() {
        return postBookingGroupInvite;
      },
      get collectionReadyJobId() {
        return collectionReadyJobId;
      },
      get jobListExecuted() {
        return jobListExecuted;
      },
      get resolvedWorkOrderId() {
        return resolvedWorkOrder?.workOrderId;
      },
      get resolvedJobId() {
        return resolvedWorkOrder?.jobId;
      },
    },
    facts: {
      turnHints: input.turnHints ?? null,
      laborFormIntent: input.laborFormIntent ?? { kind: 'ignore' },
      collectedFields,
    },
    recordVisualFacts(sheet, meta) {
      visualById.set(meta.messageId, {
        messageId: meta.messageId,
        content: meta.content ?? sheet.rawDescription,
        sheet,
      });
      writtenVisualIds.add(meta.messageId);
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
      // 坐标逐次追加，城市只由同级或更强的证据更新，包括同城查询。
      if (
        cityAttestation &&
        attestation.source === 'geocode_unique' &&
        (cityAttestation.source === 'location_share' ||
          (attestation.nationwideSearch && !cityAttestation.nationwideSearch))
      ) {
        if (cityAttestation.city !== attestation.city)
          logger.warn(
            `[ledger] 同轮城市保留较强出处: kept=${cityAttestation.city}, suppressed=${attestation.city}`,
          );
        return;
      }
      cityAttestation = { ...attestation };
    },
    recordConfirmedBooking(booking) {
      if (booking.workOrderId == null && booking.jobId == null) return;
      const sameOrder = confirmedBookings.find(
        (entry) => booking.workOrderId != null && entry.workOrderId === booking.workOrderId,
      );
      const sameJob = confirmedBookings.filter(
        (entry) =>
          booking.jobId != null &&
          entry.jobId === booking.jobId &&
          entry.ownedByCandidate === booking.ownedByCandidate,
      );
      const previous =
        sameOrder ??
        sameJob.find((entry) => entry.workOrderId == null) ??
        (booking.workOrderId == null && sameJob.length === 1 ? sameJob[0] : undefined);
      if (previous) {
        if (previous.ownedByCandidate === false && booking.ownedByCandidate) return;
        confirmedBookings.splice(confirmedBookings.indexOf(previous), 1);
      }
      const prior = previous?.ownedByCandidate === booking.ownedByCandidate ? previous : undefined;
      confirmedBookings.unshift({
        ...prior,
        ...booking,
        workOrderId: booking.workOrderId ?? prior?.workOrderId,
        jobId: booking.jobId ?? prior?.jobId ?? null,
        source: booking.source ?? prior?.source ?? 'active_booking',
        storeCity:
          booking.storeCity ??
          (booking.jobId == null || prior?.jobId === booking.jobId ? prior?.storeCity : undefined),
        brandName: booking.brandName ?? prior?.brandName,
        interviewTime: booking.interviewTime ?? prior?.interviewTime,
      });
    },
    recordBookingAttempt(succeeded) {
      bookingSucceeded = succeeded;
    },
    recordPostBookingGroupInvite(outcome) {
      postBookingGroupInvite = { ...outcome };
    },
    markCollectionReady(jobId) {
      collectionReadyJobId = jobId;
    },
    markJobListExecuted() {
      jobListExecuted = true;
    },
    recordResolvedWorkOrder(input) {
      resolvedWorkOrder = {
        workOrderId: input.workOrderId,
        jobId:
          input.jobId ??
          (resolvedWorkOrder?.workOrderId === input.workOrderId
            ? resolvedWorkOrder.jobId
            : undefined),
      };
    },
    recordFetchedJobs(jobs) {
      fetchedJobs.splice(0, fetchedJobs.length, ...structuredClone(jobs));
      collectBrandMentions(
        mentionedBrands,
        jobs.flatMap((job) => [job.brandName, job.jobName]),
      );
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
      attestedFocusJob = structuredClone(job);
    },
    drain() {
      return {
        currentCandidateBrand: ledger.currentCandidateBrand,
        mentionedBrands: ledger.mentionedBrands,
        visual: structuredClone(ledger.visual),
        geo: {
          anchors: geocodeAnchors.map((anchor) => ({ ...anchor })),
          cityAttestation: cityAttestation ? { ...cityAttestation } : undefined,
          signalCities: new Set(geoSignalCities),
        },
        jobs: {
          fetchedJobs: structuredClone(fetchedJobs),
          currentFocusJob: structuredClone(ledger.jobs.currentFocusJob),
          attestedFocusJob: structuredClone(attestedFocusJob),
          lastQuery: lastQuery && { ...lastQuery },
          invalidatedJobIds: [...invalidatedJobIds],
          bookingSucceeded: ledger.jobs.bookingSucceeded,
          confirmedBookings: structuredClone(confirmedBookings),
          confirmedBookingJobIds: ledger.jobs.confirmedBookingJobIds,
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
