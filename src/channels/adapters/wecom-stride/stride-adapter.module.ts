import { Module } from '@nestjs/common';
import { BotModule } from './bot/bot.module';
import { ChatModule } from './chat/chat.module';
import { ContactModule } from './contact/contact.module';
import { CustomerModule } from './customer/customer.module';
import { GroupModule } from './group/group.module';
import { MessageSenderModule } from './message-sender/message-sender.module';
import { RoomModule } from './room/room.module';
import { WeworkUserModule } from './user/wework-user.module';

/** Stride 平台的 HTTP 接口和目录能力。 */
@Module({
  imports: [
    BotModule,
    ChatModule,
    ContactModule,
    CustomerModule,
    GroupModule,
    MessageSenderModule,
    RoomModule,
    WeworkUserModule,
  ],
  exports: [
    BotModule,
    ChatModule,
    ContactModule,
    CustomerModule,
    GroupModule,
    MessageSenderModule,
    RoomModule,
    WeworkUserModule,
  ],
})
export class StrideAdapterModule {}
