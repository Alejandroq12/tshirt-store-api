export const RECONCILIATION_QUEUE = 'reconciliation';
export const PASSWORD_CHANGED_QUEUE = 'password-changed-emails';

export const SCAN_PENDING_JOB = 'scan-pending';
export const PROCESS_STRIPE_EVENT_JOB = 'process-stripe-event';
export const SEND_PASSWORD_CHANGED_JOB = 'send-password-changed';

export const RECONCILIATION_SCHEDULER_ID = 'pending-reconciliation';
export const RECONCILIATION_INTERVAL_MS = 30_000;

export interface StripeReconciliationJob {
  eventId: string;
}

// Only the user id: the worker reads the address when it sends, so Redis holds
// neither an email address nor a token.
export interface PasswordChangedJob {
  userId: string;
}
