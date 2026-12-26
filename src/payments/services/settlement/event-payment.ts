import type Stripe from 'stripe';

// The two events the webhook accepts. Each one reports a finished payment.
export type PaidEvent =
  Stripe.CheckoutSessionCompletedEvent | Stripe.PaymentIntentSucceededEvent;

export interface EventPayment {
  paymentIntentId: string | null;
  cents: number | null;
  currency: string | null;
  // The buyer's checkout email. A Payment Intent event carries none.
  email: string | null;
}

// Stripe sends a related object as its id, or whole when it was expanded.
export const referencedId = (
  value: { id: string } | string | null,
): string | null => (typeof value === 'string' ? value : (value?.id ?? null));

export const paymentOf = (event: PaidEvent): EventPayment => {
  if (event.type === 'payment_intent.succeeded') {
    const { id, amount_received, currency } = event.data.object;
    return {
      paymentIntentId: id,
      cents: amount_received,
      currency,
      email: null,
    };
  }

  const session = event.data.object;
  return {
    paymentIntentId: referencedId(session.payment_intent),
    cents: session.amount_total,
    currency: session.currency,
    email: session.customer_details?.email ?? session.customer_email,
  };
};
