export const RECONCILIATION_QUEUE = 'reconciliation';

export const SCAN_PENDING_JOB = 'scan-pending';
export const PROCESS_STRIPE_EVENT_JOB = 'process-stripe-event';

export const RECONCILIATION_SCHEDULER_ID = 'pending-reconciliation';
export const RECONCILIATION_INTERVAL_MS = 30_000;

export interface StripeReconciliationJob {
  eventId: string;
}
