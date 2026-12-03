import { isRecognizedCityName } from './administrative-area.resolver';
import { maskCityPrefixedBusinessNames } from './city-prefixed-business-names';
import { normalizeCityName } from './geo-name.normalizer';
import { scanGeoSignalsFromText } from './geo-text-scan';
import { normalizeProvinceName, PROVINCE_NAMES_BY_CODE } from './province.data';
import { mentionsPlaceNameStandalone } from './whitelist-scanner';

const provinces = new Map(
  Object.values(PROVINCE_NAMES_BY_CODE).map((name) => [normalizeProvinceName(name), name]),
);

/** 独立标注的行政区优先于昵称片段。备注仅供内部弱提示和反证。 */
export function resolveContactRegionHints(contactName?: string): {
  city: string | null;
  provinces: readonly string[];
} {
  const name = (contactName ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
  if (!name) return { city: null, provinces: [] };
  const regionFields = name
    .split(/\s+/u)
    .filter((field) => isRecognizedCityName(field) || provinces.has(normalizeProvinceName(field)));
  const fields = regionFields.length ? regionFields : [name];
  const cities = new Set<string>();
  for (const field of fields) {
    const scan = scanGeoSignalsFromText(field, { includeAllCityHits: true });
    const hits = isRecognizedCityName(field)
      ? [field]
      : [...scan.cityHits.map((hit) => hit.key), scan.city?.value];
    for (const hit of hits) {
      const city = normalizeCityName(hit);
      if (!city || !isRecognizedCityName(city)) continue;
      const province = provinces.get(city);
      if (!province || province.endsWith('市') || hit?.endsWith('市')) cities.add(city);
    }
  }
  const region = maskCityPrefixedBusinessNames(fields.join(' '));
  return {
    city: cities.size === 1 ? [...cities][0] : null,
    provinces: [...provinces.keys()].filter((province) =>
      mentionsPlaceNameStandalone(region, province),
    ),
  };
}
