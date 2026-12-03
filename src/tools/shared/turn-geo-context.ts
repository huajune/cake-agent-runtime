import {
  getAttestedCandidateCity,
  isRecognizedCityName,
  normalizeCityName,
  resolveCityFromDistrict,
  resolveCityFromLocation,
  scanGeoSignalsFromText,
} from '@resolution/geo';
import { selectEvidenceDialogueMessages } from '@resolution/signal/corpus';
import { extractCandidateTexts } from '@resolution/signal/self-report';
import { getTurnHint } from '@resolution/turn-hints/reducer';
import type { ToolBuildContext } from '@shared-types/tool.types';

/** 查岗时优先按本轮原话定位；多城未决时不静默取会话城市。 */
export function resolveEffectiveTurnCity({ turnInput, ledger, archive }: ToolBuildContext) {
  const dialogue = turnInput.corpusBlocks
    ? selectEvidenceDialogueMessages(turnInput.corpusBlocks)
    : turnInput.messages;
  const roles = dialogue.map((message) =>
    message && typeof message === 'object' && 'role' in message ? message.role : undefined,
  );
  const current = dialogue.slice(roles.lastIndexOf('assistant') + 1);
  const spokenTexts = extractCandidateTexts(
    current.length ? current : [{ role: 'user', content: turnInput.currentUserMessage }],
    { includeVisualSelfReports: false },
  );
  const cities = new Set<string>();
  const addCity = (candidate: string | null | undefined) => {
    const city = normalizeCityName(candidate);
    if (city && isRecognizedCityName(city)) cities.add(city);
  };
  for (const text of spokenTexts) {
    const scan = scanGeoSignalsFromText(text, { includeAllCityHits: true });
    for (const hit of scan.cityHits) addCity(hit.key);
    for (const hit of scan.districtHits) addCity(resolveCityFromDistrict(hit.key));
    for (const hit of scan.locationHits) addCity(resolveCityFromLocation(hit.key));
    addCity(scan.city?.value);
  }
  const hint = getTurnHint(ledger.facts.turnHints, 'preferences.city', { minConfidence: 'high' });
  if (
    typeof hint?.value === 'string' &&
    hint.evidence.quote &&
    spokenTexts.some((text) => text.includes(hint.evidence.quote))
  ) {
    addCity(hint.value);
  }
  const spokenCity = cities.size === 1 ? [...cities][0] : null;
  const city = cities.size
    ? spokenCity
    : (getAttestedCandidateCity(ledger.geo.cityAttestation) ?? archive.confirmedCity ?? null);
  return { spokenTexts, spokenCity, city };
}
