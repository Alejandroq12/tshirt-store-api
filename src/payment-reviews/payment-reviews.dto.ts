import { IsEnum, IsOptional, IsString, IsUUID, Min } from 'class-validator';

import {
  MaxCodePoints,
  MinCodePoints,
} from '../common/validation/code-points.decorator';
import { IntegerQuery } from '../common/validation/integer-query.decorator';
import { WellFormedText } from '../common/validation/well-formed-text.decorator';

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

export class PaymentReviewSettlementRequest {
  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(500)
  note!: string;
}
