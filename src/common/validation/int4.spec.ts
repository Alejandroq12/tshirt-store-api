import { INT4_MAX } from './int4';

describe('INT4_MAX', () => {
  it('is the largest PostgreSQL int value', () => {
    expect(INT4_MAX).toBe(2 ** 31 - 1);
  });
});
