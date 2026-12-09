/**
 * TypeSafe System One（Jev 决策模型）HTTP 契约。
 *
 * 只收运行时实际使用的 Noul（是/否概率）原语；其他原语（choice/score/box）未接线，
 * 需要时按官方 API Reference 补类型与响应校验，不要在调用方手写松散对象。
 * 文档：https://docs.typesafe.ai/primitives/noul.md
 */
export interface SystemOneNoulQuestion {
  type: 'noul';
  /** 模型回答的是/否问题。 */
  instructions: string;
  /** 什么算“是”、什么算“否”；可选，但生产判定应写明以免按字面猜。 */
  criteria?: { true: string; false: string };
}

export interface SystemOneRequest {
  /** 生产判定须钉具体版本（如 jev-1.14.0），不用 jev-latest 别名，阈值随版本标定。 */
  model: string;
  /** 待判定内容：纯文本或 JSON 对象，问题按键名引用。 */
  state: string | Record<string, unknown>;
  questions: Record<string, SystemOneNoulQuestion>;
}

export interface SystemOneResult {
  /** 服务端实际执行的模型版本。 */
  model: string;
  /** 每个问题 ID 对应“是”的概率（0–1）。 */
  nouls: Record<string, number>;
  inputTokens?: number;
  latencyMs: number;
}

export const TYPESAFE_PROVIDER = { DIRECT: 'typesafe', OHMYGPT: 'ohmygpt' } as const;
export type TypesafeProvider = (typeof TYPESAFE_PROVIDER)[keyof typeof TYPESAFE_PROVIDER];

export const TYPESAFE_ERROR_KIND = {
  /** 未配置 API key。 */
  UNCONFIGURED: 'unconfigured',
  /** 超过调用方给的时间预算。 */
  TIMEOUT: 'timeout',
  /** 服务端返回非 2xx（含 429 限流、529 过载）。 */
  HTTP: 'http',
  /** 2xx 但响应缺题或概率越界。 */
  INVALID_RESPONSE: 'invalid_response',
  /** DNS / TLS / 连接失败等网络层错误。 */
  NETWORK: 'network',
} as const;

export type TypesafeErrorKind = (typeof TYPESAFE_ERROR_KIND)[keyof typeof TYPESAFE_ERROR_KIND];

export class TypesafeRequestError extends Error {
  constructor(
    public readonly kind: TypesafeErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'TypesafeRequestError';
  }
}
