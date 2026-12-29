import { IsInt, IsString, IsUUID, Matches, Max, Min } from 'class-validator';

import { INT4_MAX } from '../common/validation/int4';
import {
  MaxCodePoints,
  MinCodePoints,
} from '../common/validation/code-points.decorator';
import { IntegerQuery } from '../common/validation/integer-query.decorator';
import { OptionalProperty } from '../common/validation/optional-property.decorator';
import { WellFormedText } from '../common/validation/well-formed-text.decorator';

const POSITIVE_AMOUNT = /^(?!0\.00$)(0|[1-9]\d{0,7})\.\d{2}$/;

export class SkuIdParams {
  @IsUUID()
  skuId!: string;
}

export class ListStockMovementsQuery {
  @IntegerQuery()
  @Min(1)
  limit!: number;

  @IntegerQuery()
  @Min(0)
  offset!: number;
}

export class CreateSkuRequest {
  @IsUUID()
  productId!: string;

  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(64)
  skuCode!: string;

  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(20)
  size!: string;

  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(40)
  color!: string;

  @IsString()
  @Matches(POSITIVE_AMOUNT)
  price!: string;

  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  stockQuantity!: number;
}

export class UpdateSkuRequest {
  @OptionalProperty()
  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(64)
  skuCode?: string;

  @OptionalProperty()
  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(20)
  size?: string;

  @OptionalProperty()
  @IsString()
  @WellFormedText()
  @MinCodePoints(1)
  @MaxCodePoints(40)
  color?: string;

  @OptionalProperty()
  @IsString()
  @Matches(POSITIVE_AMOUNT)
  price?: string;

  @OptionalProperty()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  stockQuantity?: number;

  // The stock the manager saw when counting.
  @OptionalProperty()
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  expectedStockQuantity?: number;
}
