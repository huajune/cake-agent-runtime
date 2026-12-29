import { Body, Controller, Logger, Post } from '@nestjs/common';
import { RawResponse, Public } from '@infra/server/response/decorators/api-response.decorator';
import { StrideWebhookService } from './stride-webhook.service';
import { MessageCallbackAdapterService } from './callback-adapter.service';

@Public()
@Controller('message')
export class MessageIngressController {
  private readonly logger = new Logger(MessageIngressController.name);

  constructor(
    private readonly messageService: StrideWebhookService,
    private readonly callbackAdapter: MessageCallbackAdapterService,
  ) {}

  @RawResponse()
  @Post()
  receiveMessage(@Body() body: unknown) {
    // 持久化失败必须让平台重试。
    const normalizedCallback = this.callbackAdapter.normalizeCallback(body);
    if (!normalizedCallback) return { success: true, message: 'Message ignored' };
    return this.messageService.handleMessage(normalizedCallback);
  }

  @RawResponse()
  @Post('sent-result')
  async receiveSentResult(@Body() body: unknown) {
    this.logger.debug('接收到发送结果回调 (sent-result)');
    return this.messageService.handleSentResult(body);
  }

  @RawResponse()
  @Post('sentResult')
  async receiveSentResultCamelCase(@Body() body: unknown) {
    this.logger.debug('接收到发送结果回调 (sentResult)');
    return this.messageService.handleSentResult(body);
  }
}
