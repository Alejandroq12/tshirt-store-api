import { durationMilliseconds } from './duration';

describe('durationMilliseconds', () => {
  it.each([
    ['1ms', 1],
    ['1s', 1_000],
    ['1m', 60_000],
    ['1h', 3_600_000],
    ['1d', 86_400_000],
    ['1w', 604_800_000],
    ['1y', 31_536_000_000],
  ])('converts %s to %i milliseconds', (duration, milliseconds) => {
    expect(durationMilliseconds(duration)).toBe(milliseconds);
  });
});
