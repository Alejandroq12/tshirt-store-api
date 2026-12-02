import { buildMessage, isEmail, ValidateBy } from 'class-validator';

const UNPAIRED_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// PostgreSQL text cannot hold U+0000 and an unpaired surrogate has no UTF-8
// form, so a string carrying either reached the database as a bare 500.
export const isWellFormedText = (value: unknown): value is string =>
  typeof value === 'string' &&
  !value.includes('\u0000') &&
  !UNPAIRED_SURROGATE.test(value);

export const WellFormedText = () =>
  ValidateBy({
    name: 'wellFormedText',
    validator: {
      validate: (value: unknown): boolean => isWellFormedText(value),
      defaultMessage: buildMessage(
        (eachPrefix) =>
          `${eachPrefix}$property must not contain a NUL character or an unpaired surrogate`,
      ),
    },
  });

// validator.js isEmail throws a URIError on an unpaired surrogate, and the
// throw escaped validation as a 500. Checking the text first keeps IsEmail's
// constraint name and message for every other input.
export const IsWellFormedEmail = () =>
  ValidateBy({
    name: 'isEmail',
    validator: {
      validate: (value: unknown): boolean =>
        isWellFormedText(value) && isEmail(value),
      defaultMessage: buildMessage(
        (eachPrefix) => `${eachPrefix}$property must be an email`,
      ),
    },
  });
