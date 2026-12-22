// nodemailer reports a refused recipient and a refused sender with the same
// code (EENVELOPE) and the same responseCode (550); only `command` tells them
// apart. Only a permanent (5xx) answer to RCPT TO is the recipient's fault. A
// refused sender is a configuration fault that would otherwise end every
// pending email, so it stays retryable.
export const isRecipientRefused = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;

  const { command, responseCode } = error as Error & {
    command?: unknown;
    responseCode?: unknown;
  };

  return (
    command === 'RCPT TO' &&
    typeof responseCode === 'number' &&
    responseCode >= 500 &&
    responseCode < 600
  );
};
