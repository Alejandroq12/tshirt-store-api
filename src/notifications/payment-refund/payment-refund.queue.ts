// Its own queue: the reconciliation queue runs one job at a time, so a refund
// waiting there on a Stripe outage would hold back the pending payments behind
// it.
export const PAYMENT_REFUND_QUEUE = 'payment-refunds';
export const REFUND_PAYMENT_JOB = 'refund-payment';
export const CHECK_REFUND_JOB = 'check-refund';

// The stored Stripe event that recorded the refund, not the Payment Intent.
export interface PaymentRefundJob {
  eventId: string;
}
