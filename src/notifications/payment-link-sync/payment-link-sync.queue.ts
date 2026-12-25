// Its own queue: the reconciliation queue runs one job at a time, so a Stripe
// outage held there would delay the pending payments behind it.
export const PAYMENT_LINK_SYNC_QUEUE = 'payment-link-sync';
export const SYNC_PAYMENT_LINK_JOB = 'sync-payment-link';

export interface PaymentLinkSyncJob {
  paymentLinkId: string;
}
