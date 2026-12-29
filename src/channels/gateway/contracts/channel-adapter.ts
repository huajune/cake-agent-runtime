import type { InboundMessage } from './inbound-message';
import type { DeliveryContext } from './message.types';

/** 仅转交本次发送需要的地址、凭证、内容与幂等键。 */
export type TextCommand = Pick<
  DeliveryContext,
  | 'strideTarget'
  | 'acceptedScope'
  | 'token'
  | 'imBotId'
  | 'imContactId'
  | 'imRoomId'
  | 'chatId'
  | '_apiType'
  | 'externalRequestId'
> & { text: string; attempt?: ReplyAttempt };

export interface ReplyAttempt {
  turn: import('@biz/reply-execution/reply-execution.types').ReplyTurn;
  index: number;
  actionId: string;
  dispatchAttemptId: string;
  dispatchUntil: string;
  recheck: () => Promise<boolean>;
}
export interface ReplyRoute {
  corpId: string;
  accountId: string;
  primary: Partial<InboundMessage>;
  message?: InboundMessage;
}

export interface DesktopReceipt {
  outcome: 'ui_observed';
  imBotId: string;
  externalRequestId: string;
  dispatchAttemptId: string;
  permitId: string;
  sessionId: string;
}

export interface ChannelAdapter {
  readonly connectionId: string;
  /** 核对持久化路由与本次输入，不访问外部服务。 */
  matchesRoute(route: ReplyRoute): boolean;
  /** 仅在确实需要发出下一段时获取凭证。 */
  resolveCredentials(route: ReplyRoute): Promise<{ token: string; groupId?: string }>;
  /** 只有明确受理才正常返回。未知结果必须抛错并停止续发。 */
  sendText(command: TextCommand): Promise<void | DesktopReceipt>;
}
