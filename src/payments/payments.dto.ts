import { IsBoolean, IsInt, IsUUID, Max, Min } from 'class-validator';

import { IntegerQuery } from '../common/validation/integer-query.decorator';
import { INT4_MAX } from '../common/validation/int4';

export class PaymentLinkCreateRequest {
  @IsUUID()
  skuId!: string;

  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  quantity!: number;
}

export class ListPaymentLinksQuery {
  @IntegerQuery()
  @Min(1)
  limit!: number;

  @IntegerQuery()
  @Min(0)
  offset!: number;
}

export class PaymentLinkIdParams {
  @IsUUID()
  paymentLinkId!: string;
}

export class PaymentLinkUpdateRequest {
  @IsBoolean()
  disabled!: boolean;
}

export class PaymentIntentCreateRequest {
  @IsUUID()
  orderId!: string;
}
