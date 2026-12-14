import type { SendMessageType } from '@enums/send-message.enum';
import type { WecomApiType } from '@shared-types/wecom-api.types';

type LocationMessage =
  | {
      messageType: SendMessageType.LOCATION;
      payload: {
        accuracy: number;
        address: string;
        latitude: number;
        longitude: number;
        name: string;
      };
    }
  | {
      messageType: SendMessageType.TEXT;
      payload: { text: string };
    };

/** 工具的独立动作由 ToolActionService 核对许可与执行证据。 */
export abstract class LocationSender {
  abstract sendMessage(
    command: LocationMessage & {
      token?: string;
      imBotId?: string;
      imContactId?: string;
      imRoomId?: string;
      chatId?: string;
      _apiType?: WecomApiType;
      externalRequestId?: string;
    },
  ): Promise<unknown>;
}
