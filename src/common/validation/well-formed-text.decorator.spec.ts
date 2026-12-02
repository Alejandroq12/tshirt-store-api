import { plainToInstance } from 'class-transformer';
import { IsEmail, validateSync } from 'class-validator';

import {
  IsWellFormedEmail,
  WellFormedText,
} from './well-formed-text.decorator';

class Named {
  @WellFormedText()
  value!: unknown;
}

class Addressed {
  @IsWellFormedEmail()
  email!: unknown;
}

const constraintsOf = (value: unknown) =>
  validateSync(plainToInstance(Named, { value })).map(
    ({ constraints }) => constraints,
  );

const emailConstraintsOf = (email: unknown) =>
  validateSync(plainToInstance(Addressed, { email })).map(
    ({ constraints }) => constraints,
  );

describe('WellFormedText', () => {
  it.each(['', 'Classic Crew', 'Camiseta \u{1F455}', 'A️'])(
    'accepts %p',
    (value) => {
      expect(constraintsOf(value)).toEqual([]);
    },
  );

  it.each([
    ['a NUL character', 'Crew\u0000'],
    ['an unpaired high surrogate', 'Crew\uD83D'],
    ['an unpaired low surrogate', '\uDC55Crew'],
    ['two high surrogates in a row', '\uD83D👕'],
  ])('rejects %s', (_label, value) => {
    expect(constraintsOf(value)).toEqual([
      {
        wellFormedText:
          'value must not contain a NUL character or an unpaired surrogate',
      },
    ]);
  });

  it('rejects a value that is not a string', () => {
    expect(constraintsOf(42)).toHaveLength(1);
  });
});

describe('IsWellFormedEmail', () => {
  it('accepts an address and keeps IsEmail’s message for a bad one', () => {
    expect(emailConstraintsOf('ana@example.com')).toEqual([]);
    expect(emailConstraintsOf('not-an-email')).toEqual([
      { isEmail: 'email must be an email' },
    ]);
  });

  it('rejects an unpaired surrogate instead of throwing', () => {
    expect(emailConstraintsOf('\uD800@example.com')).toEqual([
      { isEmail: 'email must be an email' },
    ]);
  });

  it('closes the URIError that IsEmail throws on the same input', () => {
    class Unchecked {
      @IsEmail()
      email!: unknown;
    }

    expect(() =>
      validateSync(plainToInstance(Unchecked, { email: '\uD800@example.com' })),
    ).toThrow(URIError);
  });
});
