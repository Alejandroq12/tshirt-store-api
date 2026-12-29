import type Stripe from 'stripe';

// open: the client can still pay it. taken: Stripe has the money or is moving
// it. cancelled: it can never be paid.
export type PaymentIntentState = 'open' | 'taken' | 'cancelled';

// https://docs.stripe.com/payments/paymentintents/lifecycle
export const paymentIntentState = (
  status: Stripe.PaymentIntent.Status,
): PaymentIntentState => {
  switch (status) {
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action':
      return 'open';
    case 'canceled':
      return 'cancelled';
    // A status this code does not know counts as taken too: refusing a payment
    // is safer than charging twice.
    default:
      return 'taken';
  }
};
