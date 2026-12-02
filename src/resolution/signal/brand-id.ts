/** 招聘图与品牌目录共用的 Boss 品牌 ID 字段契约。 */
export function readBrandIdMentions(text: string): Array<{ text: string; id: number }> {
  return Array.from(text.matchAll(/品牌\s*ID\s*[：:]\s*(\d{1,10})(?!\d)/gi), (match) => ({
    text: match[0],
    id: Number(match[1]),
  }));
}
