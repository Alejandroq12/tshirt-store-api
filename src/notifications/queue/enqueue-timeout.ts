// Producers run after the database commit, and the outbox rows plus the
// reconciliation scan recover any job that is not added, so an enqueue waiting
// on an unreachable Redis is abandoned rather than holding the request open.
// A late add is harmless: every job id is fixed.
export const ENQUEUE_TIMEOUT_MS = 2_000;

export const withEnqueueTimeout = <T>(work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('enqueue timed out')),
      ENQUEUE_TIMEOUT_MS,
    );
  });

  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
};
