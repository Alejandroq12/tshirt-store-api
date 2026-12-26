import { Min } from 'class-validator';

import { IntegerQuery } from '../common/validation/integer-query.decorator';

export class ListPaymentReviewsQuery {
  @IntegerQuery()
  @Min(1)
  limit!: number;

  @IntegerQuery()
  @Min(0)
  offset!: number;
}
