// SMTP has accepted the email by the time its row is written. A failed write
// that reaches BullMQ reruns the whole job, which sends the email again, so a
// short database blip is retried here. The waits stay well inside BullMQ's
// 30 s job lock.
export const RECORD_SENT_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

export const retryWrite = async (
  write: () => Promise<unknown>,
): Promise<void> => {
  for (const delay of [...RECORD_SENT_RETRY_DELAYS_MS, null]) {
    try {
      await write();
      return;
    } catch (error) {
      if (delay === null) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
};
