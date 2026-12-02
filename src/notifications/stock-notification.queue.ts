import type { JobsOptions } from 'bullmq';

export const STOCK_NOTIFICATION_QUEUE = 'stock-notifications';
export const RECONCILIATION_QUEUE = 'reconciliation';

export const SEND_STOCK_NOTIFICATION_JOB = 'send-stock-notification';
export const SCAN_PENDING_JOB = 'scan-pending';
export const PROCESS_STRIPE_EVENT_JOB = 'process-stripe-event';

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

export interface StockNotificationJob {
  notificationId: string;
}

export interface StripeReconciliationJob {
  eventId: string;
}
