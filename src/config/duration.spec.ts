import { DURATION, durationMilliseconds } from './duration';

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

  it.each(['15', 'm', '', '10x', '10S'])(
    'refuses %p, which has no unit or an unknown one',
    (duration) => {
      expect(() => durationMilliseconds(duration)).toThrow('Invalid duration');
    },
  );

  it.each(['-5m', '+5m', '1.5h', ' 5m', '5m ', '5 m'])(
    'refuses %p, which carries a sign, decimals or spaces',
    (duration) => {
      expect(() => durationMilliseconds(duration)).toThrow('Invalid duration');
    },
  );

  it('accepts a duration just inside the safe integer range', () => {
    expect(durationMilliseconds('200000y')).toBe(200000 * 31_536_000_000);
  });

  it.each(['300000y', '9007199254740992ms'])(
    'refuses %p, which is past the safe integer range',
    (duration) => {
      expect(() => durationMilliseconds(duration)).toThrow('Invalid duration');
    },
  );
});

describe('DURATION', () => {
  it('matches a whole duration', () => {
    expect(DURATION.test('15m')).toBe(true);
  });

  it.each(['x15m', '15mx'])(
    'does not match %p, which has extra text',
    (value) => {
      expect(DURATION.test(value)).toBe(false);
    },
  );
});
