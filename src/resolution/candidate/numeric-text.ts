/** 半角化全角 ASCII 数字、单位和标点，字符数不变，匹配偏移仍指向候选人原文。 */
export function normalizeNumericText(text: string): string {
  return text.replace(/[！-～]/gu, (character) => character.normalize('NFKC'));
}
