import { Transform, type TransformFnParams } from 'class-transformer';
import { ArrayUnique, IsArray, IsBoolean, IsUUID } from 'class-validator';

import { OptionalProperty } from '../common/validation/optional-property.decorator';

// PostgreSQL reads a UUID in either case and stores it in lower case, so an
// upper-case SKU id is lowered here: the response then repeats the ids the SKUs
// carry, and the same SKU named in two cases fails ArrayUnique, not a count.
const toUuidList = ({ value }: TransformFnParams): unknown => {
  if (value === undefined) return value;
  const list: unknown[] = Array.isArray(value) ? value : [value];
  return list.map((item) =>
    typeof item === 'string' ? item.toLowerCase() : item,
  );
};

const toBoolean = ({ value }: TransformFnParams): unknown => {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
};

export class UploadProductImageRequest {
  @Transform(toUuidList)
  @OptionalProperty()
  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  skuIds?: string[];

  @Transform(toBoolean)
  @OptionalProperty()
  @IsBoolean()
  primary?: boolean;
}
