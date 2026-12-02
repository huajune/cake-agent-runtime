import { isRecognizedCityName, normalizeCityName, scanGeoSignalsFromText } from '@resolution/geo';

/**
 * 企微联系人名称（昵称 + 运营备注）里的城市线索。
 *
 * 运营常把城市追加在联系人备注里（「龙虾过敏   佛山」），候选人自己也可能把城市写进昵称。
 * 仅供无城市事实的会话作内部弱线索。首轮中性询问意向城市、区域；查岗、邀群和城市确权依赖本人陈述或已核验地点。
 */
export function resolveContactCityHint(
  contactName: string | undefined,
  knownCity: string | null,
): string | null {
  if (knownCity) return null;
  const normalized = contactName
    ?.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return null;
  const city = scanGeoSignalsFromText(normalized).city?.value ?? null;
  return isRecognizedCityName(city) ? normalizeCityName(city) : null;
}
