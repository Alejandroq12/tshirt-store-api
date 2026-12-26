import { IsEnum, IsOptional, IsUUID, Min } from 'class-validator';

import { IntegerQuery } from '../common/validation/integer-query.decorator';

export enum PaymentReviewStatus {
  OPEN = 'open',
  SETTLED = 'settled',
}

export class PaymentReviewIdParams {
  @IsUUID()
  paymentReviewId!: string;
}

export class ListPaymentReviewsQuery {
  @IntegerQuery()
  @Min(1)
  limit!: number;

  @IntegerQuery()
  @Min(0)
  offset!: number;

  @IsOptional()
  @IsEnum(PaymentReviewStatus)
  status?: PaymentReviewStatus;
}
