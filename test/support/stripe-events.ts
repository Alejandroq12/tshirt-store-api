import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import Stripe from 'stripe';

const signer = new Stripe('sk_test_signature_only');

// Takes the place of StripeClient.constructEvent and checks the signature the
// same way, without a Stripe account.
export const constructEvent = (
  payload: Buffer,
  signature: string,
  secret: string,
): Stripe.Event => signer.webhooks.constructEvent(payload, signature, secret);

export const postStripeEvent = (
  app: INestApplication<App>,
  event: object,
  signature?: string,
) => {
  const payload = JSON.stringify(event);
  const header =
    signature ??
    signer.webhooks.generateTestHeaderString({
      payload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });

  return request(app.getHttpServer())
    .post('/v1/webhooks/stripe')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', header)
    .send(payload);
};

// amountReceived is in cents, as Stripe reports it. A null orderId leaves
// the metadata empty, so the order must be found by its stored intent id.
export const paymentIntentEvent = (
  orderId: string | null,
  intentId: string,
  amountReceived: number,
) => ({
  id: `evt_${randomUUID()}`,
  type: 'payment_intent.succeeded',
  created: Math.floor(Date.now() / 1000),
  data: {
    object: {
      id: intentId,
      status: 'succeeded',
      amount_received: amountReceived,
      currency: 'usd',
      metadata: orderId ? { orderId } : {},
    },
  },
});

// The sale of 50.00 USD through the Payment Link plink_checkout.
export const checkoutSessionEvent = (email: string, intentId: string) => ({
  id: `evt_${randomUUID()}`,
  type: 'checkout.session.completed',
  created: Math.floor(Date.now() / 1000),
  data: {
    object: {
      id: `cs_${randomUUID()}`,
      payment_link: 'plink_checkout',
      payment_intent: intentId,
      payment_status: 'paid',
      amount_total: 5000,
      currency: 'usd',
      customer_details: { email },
    },
  },
});

// The other event Stripe sends for a Checkout Session. It names no order.
export const checkoutIntentEvent = (intentId: string) => ({
  id: `evt_${randomUUID()}`,
  type: 'payment_intent.succeeded',
  created: Math.floor(Date.now() / 1000),
  data: { object: { id: intentId, status: 'succeeded', metadata: {} } },
});

// Stripe may report one payment with two events, each with its own id.
export const repeatOf = <Event extends { id: string }>(
  event: Event,
): Event => ({
  ...event,
  id: `evt_${randomUUID()}`,
});
