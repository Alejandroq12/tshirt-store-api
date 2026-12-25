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
