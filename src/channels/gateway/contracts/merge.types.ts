import { InboundMessage } from './inbound-message';
import { ConversationStatus } from '@enums/message-merge.enum';

export interface PendingMessage {
  messageData: InboundMessage;
  receivedAt: number;
}

export interface MessageMergeQueue {
  messages: PendingMessage[];
  timer: NodeJS.Timeout;
  firstMessageTime: number;
}

export type MessageProcessorFn = (messages: InboundMessage[]) => Promise<void>;

export interface AgentRequestMetadata {
  startTime: number;
  retryCount: number;
  messageCount: number;
}

export interface ConversationState {
  chatId: string;
  status: ConversationStatus;
  firstMessageTime: number;
  initialTimer?: NodeJS.Timeout;
  pendingMessages: PendingMessage[];
  currentRequest?: AgentRequestMetadata;
  lastUpdateTime: number;
}

export interface PersistableConversationState {
  chatId: string;
  status: ConversationStatus;
  firstMessageTime: number;
  pendingMessages: PendingMessage[];
  currentRequest?: AgentRequestMetadata;
  lastUpdateTime: number;
}
