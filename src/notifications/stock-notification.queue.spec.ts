import {
  FAILED_JOB_RETRY_AFTER_MS,
  isDueForRetry,
} from './stock-notification.queue';

describe('isDueForRetry', () => {
  const NOW = 1_800_000_000_000;

  it('waits the full interval after a job failed', () => {
    expect(
      isDueForRetry({ finishedOn: NOW - FAILED_JOB_RETRY_AFTER_MS + 1 }, NOW),
    ).toBe(false);
    expect(
      isDueForRetry({ finishedOn: NOW - FAILED_JOB_RETRY_AFTER_MS }, NOW),
    ).toBe(true);
  });

  it('retries a failed job that records no finish time', () => {
    expect(isDueForRetry({}, NOW)).toBe(true);
  });

  it('spaces retries well beyond the 30 s scan', () => {
    expect(FAILED_JOB_RETRY_AFTER_MS).toBeGreaterThanOrEqual(10 * 30_000);
  });
});
