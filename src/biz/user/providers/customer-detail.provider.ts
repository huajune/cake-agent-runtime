export interface CustomerDetailRequest {
  token: string;
  imBotId?: string;
  imContactId?: string;
  wecomUserId?: string;
  externalUserId?: string;
}

export interface CustomerDetailResponse {
  errcode?: number;
  errmsg?: string;
  data?: {
    gender?: number | string | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export abstract class CustomerDetailProvider {
  abstract getCustomerDetailV2(params: CustomerDetailRequest): Promise<CustomerDetailResponse>;
}
