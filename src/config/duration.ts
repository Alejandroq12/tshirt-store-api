export const DURATION = /^(\d+)(ms|s|m|h|d|w|y)$/;

const UNIT_MILLISECONDS = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
} as const;

export const durationMilliseconds = (duration: string): number => {
  const match = DURATION.exec(duration);
  if (!match) throw new Error(`Invalid duration: ${duration}`);

  const amount = Number(match[1]);
  const result =
    amount * UNIT_MILLISECONDS[match[2] as keyof typeof UNIT_MILLISECONDS];
  if (!Number.isSafeInteger(result))
    throw new Error(`Invalid duration: ${duration}`);

  return result;
};
