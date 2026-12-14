import { toErrorMessage } from '@infra/utils/error.util';
import { Injectable, Logger } from '@nestjs/common';
import { CustomerDetailProvider } from '@biz/user/providers/customer-detail.provider';
import { normalizeGenderValue } from '@resolution/candidate/gender';

export interface CandidateGenderLookupParams {
  token?: string;
  imBotId?: string;
  imContactId?: string;
  wecomUserId?: string;
  externalUserId?: string;
}

@Injectable()
export class CandidateProfileEnrichmentService {
  private readonly logger = new Logger(CandidateProfileEnrichmentService.name);

  constructor(private readonly customerService: CustomerDetailProvider) {}

  async lookupGenderFromCustomerDetail(
    params: CandidateGenderLookupParams,
  ): Promise<'男' | '女' | null> {
    const token = params.token?.trim();
    const imBotId = params.imBotId?.trim();
    const imContactId = params.imContactId?.trim();
    const wecomUserId = params.wecomUserId?.trim();
    const externalUserId = params.externalUserId?.trim();
    const hasSystemLocator = Boolean(imBotId && imContactId);
    const hasWecomLocator = Boolean(wecomUserId && externalUserId);

    if (!token || (!hasSystemLocator && !hasWecomLocator)) {
      return null;
    }

    try {
      const detail = await this.customerService.getCustomerDetailV2({
        token,
        imBotId,
        imContactId,
        wecomUserId,
        externalUserId,
      });
      return normalizeGenderValue(detail?.data?.gender);
    } catch (error) {
      const message = toErrorMessage(error);
      this.logger.warn(
        `getCustomerDetailV2 失败，跳过性别补全: ${message} (imBotId=${imBotId ?? '-'}, wecomUserId=${wecomUserId ?? '-'})`,
      );
      return null;
    }
  }
}
