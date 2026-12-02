/** 地理扫描的专名排除项。仅遮住完整名称，后续独立出现的地名仍保留原始位置。 */
const CITY_PREFIXED_BUSINESS_NAMES = [
  '成都你六姐',
  '成都你6姐',
  '南京大牌档',
  '广州酒家',
  '上海阿姨',
  '重庆小面',
  '兰州拉面',
] as const;

export function maskCityPrefixedBusinessNames(text: string): string {
  for (const name of CITY_PREFIXED_BUSINESS_NAMES) {
    if (text.includes(name)) text = text.split(name).join(' '.repeat(name.length));
  }
  return text;
}
