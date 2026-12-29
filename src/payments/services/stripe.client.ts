import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

import type { EnvironmentVariables } from '../../config/env.validation';

// Heroku's router answers 503 after 30 s. Two 10 s attempts end first, so a
// stalled Stripe call becomes the declared 502 before anything is stored.
export const STRIPE_TIMEOUT_MS = 10_000;
export const STRIPE_MAX_NETWORK_RETRIES = 1;

// Stripe's code for a refund of a charge that is already fully refunded:
// https://docs.stripe.com/error-codes#charge-already-refunded
const CHARGE_ALREADY_REFUNDED = 'charge_already_refunded';

// Read by shape, not by class, so a test double's error is recognised too.
export const isAlreadyRefunded = (error: unknown): boolean =>
  error instanceof Error &&
  (error as Error & { code?: unknown }).code === CHARGE_ALREADY_REFUNDED;

// The request cannot be met as it is, such as a refund of a disputed payment, so
// a retry gets the same answer. A lost connection, a rate limit and an outage
// have other types: https://docs.stripe.com/error-handling
export const isRefusedByStripe = (
  error: unknown,
): error is Error & { code?: string } =>
  error instanceof Error &&
  (error as Error & { type?: unknown }).type === 'StripeInvalidRequestError';

// The total is under or over what Stripe charges at once. The limits differ by
// currency, so Stripe is asked instead of copying them:
// https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts
const AMOUNT_NOT_CHARGEABLE = ['amount_too_small', 'amount_too_large'];

export const isAmountRefused = (error: unknown): boolean =>
  error instanceof Error &&
  AMOUNT_NOT_CHARGEABLE.includes(
    (error as Error & { code?: unknown }).code as string,
  );

const refundIdempotencyKey = (paymentIntentId: string): string =>
  `refund-${paymentIntentId}`;

@Injectable()
export class StripeClient {
  private readonly client: Stripe;

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    this.client = new Stripe(config.get('STRIPE_SECRET_KEY', { infer: true }), {
      apiVersion: config.get('STRIPE_API_VERSION', {
        infer: true,
      }),
      typescript: true,
      timeout: STRIPE_TIMEOUT_MS,
      maxNetworkRetries: STRIPE_MAX_NETWORK_RETRIES,
    });
  }

  createPaymentLink(
    params: Stripe.PaymentLinkCreateParams,
  ): Promise<Stripe.PaymentLink> {
    return this.client.paymentLinks.create(params);
  }

  setPaymentLinkActive(
    id: string,
    active: boolean,
  ): Promise<Stripe.PaymentLink> {
    return this.client.paymentLinks.update(id, { active });
  }

  createPaymentIntent(
    params: Stripe.PaymentIntentCreateParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.PaymentIntent> {
    return this.client.paymentIntents.create(params, options);
  }

  // The intent as it is now. A replay under the key it was created with returns
  // the first answer, whatever happened to the payment since.
  retrievePaymentIntent(id: string): Promise<Stripe.PaymentIntent> {
    return this.client.paymentIntents.retrieve(id);
  }

  cancelPaymentIntent(id: string): Promise<Stripe.PaymentIntent> {
    return this.client.paymentIntents.cancel(id);
  }

  // A full refund under one key per Payment Intent, so a retried job or a
  // second event for the same payment gets the first refund back. Stripe may
  // prune a key after 24 hours; the caller stores the result for that reason.
  refundPaymentIntent(paymentIntentId: string): Promise<Stripe.Refund> {
    return this.client.refunds.create(
      { payment_intent: paymentIntentId },
      { idempotencyKey: refundIdempotencyKey(paymentIntentId) },
    );
  }

  // The refund as it is now: one Stripe accepted can still fail days later.
  retrieveRefund(id: string): Promise<Stripe.Refund> {
    return this.client.refunds.retrieve(id);
  }

  // Whether Stripe returned any money of this payment, in full or in part. The
  // charge holds that, not the intent, whose status stays succeeded.
  async isPaymentRefunded(paymentIntentId: string): Promise<boolean> {
    const { latest_charge: charge } = await this.client.paymentIntents.retrieve(
      paymentIntentId,
      { expand: ['latest_charge'] },
    );
    return (
      charge !== null &&
      typeof charge === 'object' &&
      charge.amount_refunded > 0
    );
  }

  constructEvent(
    payload: Buffer,
    signature: string,
    secret: string,
  ): Stripe.Event {
    return this.client.webhooks.constructEvent(payload, signature, secret);
  }
}
