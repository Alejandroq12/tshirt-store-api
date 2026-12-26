import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import {
  ListPaymentReviewsQuery,
  PaymentReviewSettlementRequest,
} from './payment-reviews.dto';

const invalidFields = <Request extends object>(
  type: new () => Request,
  input: object,
): string[] =>
  validateSync(plainToInstance(type, input)).map(({ property }) => property);

describe('ListPaymentReviewsQuery', () => {
  it.each([{}, { status: 'open' }, { status: 'settled' }])(
    'accepts a page with %j',
    (filter) => {
      expect(
        invalidFields(ListPaymentReviewsQuery, {
          limit: '20',
          offset: '0',
          ...filter,
        }),
      ).toEqual([]);
    },
  );

  it.each([
    [{ offset: '0' }, 'limit'],
    [{ limit: '0', offset: '0' }, 'limit'],
    [{ limit: '20' }, 'offset'],
    [{ limit: '20', offset: '-1' }, 'offset'],
    [{ limit: '20', offset: '0', status: 'closed' }, 'status'],
  ])('refuses %j', (query, field) => {
    expect(invalidFields(ListPaymentReviewsQuery, query)).toEqual([field]);
  });
});

describe('PaymentReviewSettlementRequest', () => {
  it.each(['x', 'x'.repeat(500), '\u{1F455}'.repeat(500)])(
    'accepts a note of 1 to 500 characters',
    (note) => {
      expect(invalidFields(PaymentReviewSettlementRequest, { note })).toEqual(
        [],
      );
    },
  );

  it.each([
    ['no note', {}],
    ['a null note', { note: null }],
    ['an empty note', { note: '' }],
    ['a note of 501 characters', { note: 'x'.repeat(501) }],
    ['text PostgreSQL cannot store', { note: 'a\u0000b' }],
  ])('refuses %s', (_case, body) => {
    expect(invalidFields(PaymentReviewSettlementRequest, body)).toEqual([
      'note',
    ]);
  });
});
