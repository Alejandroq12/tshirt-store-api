import type { Job } from 'bullmq';

// What a failed job may put in the log. The error message is left out: an
// SMTP rejection quotes the recipient's address, and a Stripe event's full
// reason is already stored in stripe_webhook_events.error_message.
export interface JobFailureLog {
  jobId?: string;
  job?: string;
  attemptsMade?: number;
  error: string;
  code?: string;
  responseCode?: number;
}

export const jobFailureLog = (
  job: Pick<Job, 'id' | 'name' | 'attemptsMade'> | undefined,
  error: Error,
): JobFailureLog => {
  const { code, responseCode } = error as Error & {
    code?: unknown;
    responseCode?: unknown;
  };

  return {
    jobId: job?.id,
    job: job?.name,
    attemptsMade: job?.attemptsMade,
    error: error.name,
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof responseCode === 'number' ? { responseCode } : {}),
  };
};
