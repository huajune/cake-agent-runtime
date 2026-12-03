import { z } from 'zod';
import { FIELD_OWNERSHIPS, type FieldOwnership } from '../types';

/**
 * 视觉信号域（resolution/signal/visual）—— 图片/表情消息结构化事实的唯一类型定义点。
 *
 * 设计依据：docs/architecture/visual-fact-pipeline.md（附录 A 是字段白名单与裁决记录的
 * 唯一权威）。与 brand/geo 域同构：纯确定性、零 LLM、零仓内出向依赖；vision/主模型调用留在
 * channels（兜底引擎）与 tools（主路径工具）两个生产者，本域只持有 schema、归属规则与
 * 渲染/解析。
 *
 * 要守的三判据是「这是什么图 / 归谁 / 可不可信」：缺任一判据，截图里的第三方微信号、
 * 岗位门槛句就会被当候选人自陈提交进真实报名（badcase `vkikct39`）。
 */

export const VISUAL_FACT_KINDS = [
  'job_posting', // 招聘平台岗位截图/卡片/海报/列表页
  'map_location', // 地图/定位/导航/门店位置截图
  'resume', // 简历（拍照/手写/截图）—— isResumeImageDescription 的正名
  'chat_screenshot', // 聊天记录截图（双方信息混合，归属须逐字段判）
  'certificate', // 健康证/学生证等证件类
  'other', // 兜底：只有 rawDescription，行为等同现状
] as const;
export type VisualFactKind = (typeof VISUAL_FACT_KINDS)[number];

/**
 * kind 词表的模型侧释义。`Record<VisualFactKind, …>` 是硬约束：往
 * VISUAL_FACT_KINDS 加一档而不写释义，编译期即报错。
 */
const VISUAL_FACT_KIND_GLOSSES: Record<VisualFactKind, string> = {
  job_posting: '招聘平台岗位截图/卡片/海报',
  map_location: '地图/定位/导航/门店位置',
  resume: '简历本体',
  chat_screenshot: '聊天记录截图',
  certificate: '健康证等证件',
  other: '其他',
};

/**
 * 两个生产者（channels 兜底引擎 / tools 主路径工具）schema 共用的 kind 释义串。
 * 手抄一份到 describe 里就会漂移——词表是模型唯一的可见来源，此处是唯一产出点。
 */
export const VISUAL_FACT_KIND_PROMPT = VISUAL_FACT_KINDS.map(
  (kind) => `${kind}=${VISUAL_FACT_KIND_GLOSSES[kind]}`,
).join('；');

/**
 * 字段 key 白名单：
 * - candidate_address：岗位页「我的地址：XX街道」/「距我 X km」锚点——候选人设备
 *   上的真实地址，位置证据强度不低于定位分享；
 * - publisher / store：发布方、门店在图片中分别归槽，岗位查询可以核对门店，
 *   发布方不会成为品牌或岗位搜索词；
 * - 刻意不设身份证号/证件号 key：booking 用不到，纯隐私暴露面。
 *
 * 已移除的旧 key 会在 finalize 白名单过滤时静默丢弃；存量 visual_facts 无需迁移。
 */
export const VISUAL_FACT_FIELD_KEYS = [
  'phone',
  'brand',
  'job_title', // 岗位海报上可见的标题，可作为岗位名查询词。
  // 零读者分流槽：保护 brand 不被发布方名污染，砍除即劫持回归。
  'publisher',
  // 岗位海报上的门店名，可用于核对候选人询问的岗位实体。
  'store',
  'city',
  'address',
  'candidate_address',
  'other',
] as const;
export type VisualFactFieldKey = (typeof VISUAL_FACT_FIELD_KEYS)[number];

/**
 * key 词表的模型侧提示串（两个生产者共用）。
 *
 * 这里 schema 刻意收 string 而非 enum（见 VisualFactFieldSchema 注释），白名单只在
 * finalize 过滤——意味着模型能否产出合法 key，**全靠这句 describe**。词表若与
 * VISUAL_FACT_FIELD_KEYS 漂移，finalize 会接受一个模型从没被告知存在的 key：
 * 不报错、不抛类型错，只是静默少收一类事实。故由常量单向生成，不留手抄口。
 */
export const VISUAL_FACT_FIELD_KEY_PROMPT = `只能用这些值：${VISUAL_FACT_FIELD_KEYS.join(' / ')}`;

export const VisualFactFieldSchema = z.object({
  // 刻意收 string 而非 enum（生产 50 图批测实证：32/50 的模型输出含
  // 白名单外 key，如 position/distance/welfare——严格 enum 会让一个坏 key 拖垮
  // 整张 sheet 的 safeParse 触发全量降级）。白名单过滤在 finalizeVisualFactSheet
  // 做：坏字段丢弃、好字段保留，kind 判定不受牵连。
  key: z.string().min(1),
  value: z.string().min(1),
  // 生产端可缺省，finalizeVisualFactSheet 按 kind 补默认值
  ownership: z.enum(FIELD_OWNERSHIPS).optional(),
});
export type VisualFactField = z.infer<typeof VisualFactFieldSchema>;

/**
 * 单张视觉消息的结构化事实。与描述文本同源产出（同一次 vision/主模型调用）。
 *
 * 刻意不带 vision 自评置信度：置信度由消费规则按「字段类型 × 图类型」确定性
 * 赋予（如证件/简历 phone 一律 medium + 确认问答升级），模型自报置信度不可信。
 */
export const VisualFactSheetSchema = z.object({
  kind: z.enum(VISUAL_FACT_KINDS),
  fields: z.array(VisualFactFieldSchema).default([]),
  rawDescription: z.string().min(1),
});
export type VisualFactSheet = z.infer<typeof VisualFactSheetSchema>;

/** finalize 后所有字段 ownership 均已补齐的形态（消费端只见这个形态）。 */
export interface FinalizedVisualFactField {
  key: VisualFactFieldKey;
  value: string;
  ownership: FieldOwnership;
}
/** 一条已保存视觉事实的消息身份及正文。 */
export interface VisualFactEntry {
  messageId: string;
  content?: string;
  sheet: FinalizedVisualFactSheet;
}

// null 表示不同消息共用同一正文，缺键表示没有结构化出处。
export type VisualSheetIndex = ReadonlyMap<string, FinalizedVisualFactSheet | null>;

export interface FinalizedVisualFactSheet {
  kind: VisualFactKind;
  fields: FinalizedVisualFactField[];
  rawDescription: string;
  /** true = 结构化失败已降级（kind=other 空字段），行为等同现状纯文本。 */
  degraded: boolean;
}
