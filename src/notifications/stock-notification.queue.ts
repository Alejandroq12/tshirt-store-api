import type { JobsOptions } from 'bullmq';

export const STOCK_NOTIFICATION_QUEUE = 'stock-notifications';
export const RECONCILIATION_QUEUE = 'reconciliation';
// Its own queue: the reconciliation queue runs one job at a time, so a Stripe
// outage held there would delay the pending payments behind it.
export const PAYMENT_LINK_SYNC_QUEUE = 'payment-link-sync';
// Its own queue for the same reason: a Stripe outage must not hold back the
// reconciliation of pending payments.
export const PAYMENT_REFUND_QUEUE = 'payment-refunds';
// Its own queue, so a failed email never runs the refund again.
export const REFUND_EMAIL_QUEUE = 'refund-emails';
export const PASSWORD_CHANGED_QUEUE = 'password-changed-emails';

export const SEND_STOCK_NOTIFICATION_JOB = 'send-stock-notification';
export const SCAN_PENDING_JOB = 'scan-pending';
export const PROCESS_STRIPE_EVENT_JOB = 'process-stripe-event';
export const SYNC_PAYMENT_LINK_JOB = 'sync-payment-link';
export const REFUND_PAYMENT_JOB = 'refund-payment';
export const SEND_REFUND_EMAIL_JOB = 'send-refund-email';
export const SEND_PASSWORD_CHANGED_JOB = 'send-password-changed';

export const RECONCILIATION_SCHEDULER_ID = 'pending-reconciliation';
export const RECONCILIATION_INTERVAL_MS = 30_000;

// Every scheduled scan run has its own job id, so keeping failed jobs forever
// grew Redis without bound through each database outage, and a full Heroku
// Redis mini (25 MB, noeviction) stops every queue. A failed job removed here
// is added again by the next scan under the same id.
export const FAILED_JOB_RETENTION = {
  age: 7 * 24 * 60 * 60,
  count: 1_000,
} as const;

export const RETRYABLE_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
  removeOnComplete: true,
  removeOnFail: FAILED_JOB_RETENTION,
} satisfies JobsOptions;

// The scan restarts a job that used up its attempts, but no sooner than this
// after it failed. Restarting on every 30 s scan re-ran five attempts each
// time: about 14,400 SMTP attempts a day for one message a server refuses.
export const FAILED_JOB_RETRY_AFTER_MS = 5 * 60_000;

export const isDueForRetry = (
  job: { finishedOn?: number },
  now = Date.now(),
): boolean => now - (job.finishedOn ?? 0) >= FAILED_JOB_RETRY_AFTER_MS;

export interface StockNotificationJob {
  notificationId: string;
}

export interface StripeReconciliationJob {
  eventId: string;
}

export interface PaymentLinkSyncJob {
  paymentLinkId: string;
}

// The stored Stripe event that recorded the refund, not the Payment Intent.
export interface PaymentRefundJob {
  eventId: string;
}

// Only the stored event's id: the worker reads the buyer's address when it
// sends, so Redis never holds it.
export interface RefundEmailJob {
  eventId: string;
}

// Only the user id: the worker reads the address when it sends, so Redis holds
// neither an email address nor a token.
export interface PasswordChangedJob {
  userId: string;
}
