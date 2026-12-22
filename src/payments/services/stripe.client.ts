import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

import type { EnvironmentVariables } from '../../config/env.validation';

// Heroku's router answers 503 after 30 s. Two 10 s attempts end first, so a
// stalled Stripe call becomes the declared 502 before anything is stored.
export const STRIPE_TIMEOUT_MS = 10_000;
export const STRIPE_MAX_NETWORK_RETRIES = 1;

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

  cancelPaymentIntent(id: string): Promise<Stripe.PaymentIntent> {
    return this.client.paymentIntents.cancel(id);
  }

  constructEvent(
    payload: Buffer,
    signature: string,
    secret: string,
  ): Stripe.Event {
    return this.client.webhooks.constructEvent(payload, signature, secret);
  }
}
