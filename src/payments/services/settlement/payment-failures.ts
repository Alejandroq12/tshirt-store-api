import type Stripe from 'stripe';

// A retry may clear it, such as a concurrent change. The transaction rolls back
// and the event stays pending.
export const temporaryFailure = (message: string): Error => new Error(message);

const WAIT_FOR_LOCAL_DATA_MS = 24 * 60 * 60_000;

// The payment cannot be settled without a person. retryForMs is how long after
// the event something outside this service may still fix it.
export class PaymentReviewFailure extends Error {
  override readonly name = 'PaymentReviewFailure';

  constructor(
    message: string,
    readonly retryForMs: number,
  ) {
    super(message);
  }
}

// Measured from the date Stripe gave the event, not from the first attempt. A
// failure with no wait is due at once, even if the local clock runs behind.
export const isDueForReview = (
  failure: PaymentReviewFailure,
  event: Stripe.Event,
): boolean =>
  failure.retryForMs === 0 ||
  Date.now() - event.created * 1000 >= failure.retryForMs;

// What Stripe charged does not fit the order or the link, and never will.
export const mismatchFailure = (message: string): PaymentReviewFailure =>
  new PaymentReviewFailure(message, 0);

// A row this payment needs may still be written: the buyer signs up, or the
// request that created the intent stores its id.
export const missingDataFailure = (message: string): PaymentReviewFailure =>
  new PaymentReviewFailure(message, WAIT_FOR_LOCAL_DATA_MS);

// The payment can never become an order, whatever a retry finds: the stock or
// the product that would serve it is gone.
export class FinalPaymentFailure extends Error {
  override readonly name = 'FinalPaymentFailure';
}

export const finalFailure = (message: string): FinalPaymentFailure =>
  new FinalPaymentFailure(message);
