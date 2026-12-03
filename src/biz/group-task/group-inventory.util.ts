import { normalizeCityName } from '@resolution/geo';
import type { GroupContext } from './group-task.types';

export interface CityGroupInventory {
  city: string;
  industries: Array<{ industry: string; groupCount: number; availableCount: number }>;
}

export function hasGroupCapacity(group: GroupContext, memberLimit: number): boolean {
  return (
    Boolean(group.imRoomId) && (group.memberCount === undefined || group.memberCount < memberLimit)
  );
}

export function collectAvailableGroupCities(
  groups: readonly GroupContext[],
  memberLimit: number,
): ReadonlySet<string> {
  const cities = new Set<string>();
  for (const group of groups) {
    const city = normalizeCityName(group.city);
    if (city && hasGroupCapacity(group, memberLimit)) cities.add(city);
  }
  return cities;
}

export function summarizeCityGroupInventory(
  city: string,
  groups: readonly GroupContext[],
  memberLimit: number,
): CityGroupInventory {
  const target = normalizeCityName(city);
  const byIndustry = new Map<string, CityGroupInventory['industries'][number]>();
  for (const group of groups) {
    if (!target || normalizeCityName(group.city) !== target) continue;
    const industry = group.industry ?? '未分类';
    const entry = byIndustry.get(industry) ?? { industry, groupCount: 0, availableCount: 0 };
    entry.groupCount += 1;
    if (hasGroupCapacity(group, memberLimit)) entry.availableCount += 1;
    byIndustry.set(industry, entry);
  }
  return {
    city,
    industries: Array.from(byIndustry.values()).sort((a, b) => b.groupCount - a.groupCount),
  };
}
