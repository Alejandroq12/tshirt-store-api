import { Prisma } from '@prisma/client';

import { exceedsMaxAmount } from './max-amount';

describe('exceedsMaxAmount', () => {
  it('accepts the largest decimal(10,2) amount', () => {
    expect(exceedsMaxAmount(new Prisma.Decimal('99999999.99'))).toBe(false);
  });

  it('flags an amount one cent over the limit', () => {
    expect(exceedsMaxAmount(new Prisma.Decimal('100000000.00'))).toBe(true);
  });

  it.each(['0.00', '25.50'])('accepts %s', (amount) => {
    expect(exceedsMaxAmount(new Prisma.Decimal(amount))).toBe(false);
  });
});
