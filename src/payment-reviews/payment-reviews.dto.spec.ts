import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { ListPaymentReviewsQuery } from './payment-reviews.dto';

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
