import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

import type { EnvironmentVariables } from '../../config/env.validation';
import {
  isAlreadyRefunded,
  isAmountRefused,
  isRefusedByStripe,
  STRIPE_MAX_NETWORK_RETRIES,
  STRIPE_TIMEOUT_MS,
  StripeClient,
} from './stripe.client';

const WEBHOOK_SECRET = 'whsec_test_client';

const ENVIRONMENT: Partial<EnvironmentVariables> = {
  STRIPE_SECRET_KEY: 'sk_test_client',
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_API_VERSION: '2026-08-26.dahlia',
};

const clientWith = () =>
  new StripeClient({
    get: (key: keyof EnvironmentVariables) => ENVIRONMENT[key],
  } as unknown as ConfigService<EnvironmentVariables, true>);

const signer = new Stripe('sk_test_signer');

const PAYLOAD = JSON.stringify({
  id: 'evt_1',
  object: 'event',
  type: 'payment_intent.succeeded',
  data: { object: { id: 'pi_1', object: 'payment_intent' } },
});

const sign = (payload: string, secret = WEBHOOK_SECRET, timestamp?: number) =>
  signer.webhooks.generateTestHeaderString({ payload, secret, timestamp });

describe('StripeClient', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('configuration', () => {
    it('ends every attempt at a Stripe call before the 30 s router timeout', () => {
      const stripe = clientWith()['client'];

      expect(stripe.getApiField('timeout')).toBe(STRIPE_TIMEOUT_MS);
      expect(stripe.getMaxNetworkRetries()).toBe(STRIPE_MAX_NETWORK_RETRIES);
      expect(STRIPE_TIMEOUT_MS * (STRIPE_MAX_NETWORK_RETRIES + 1)).toBeLessThan(
        30_000,
      );
    });
  });

  describe('constructEvent', () => {
    it('returns the event whose raw body was signed with the webhook secret', () => {
      const event = clientWith().constructEvent(
        Buffer.from(PAYLOAD),
        sign(PAYLOAD),
        WEBHOOK_SECRET,
      );

      expect(event).toMatchObject({
        id: 'evt_1',
        type: 'payment_intent.succeeded',
      });
    });

    it.each([
      ['a body changed after signing', `${PAYLOAD} `, sign(PAYLOAD)],
      [
        'a signature made with another secret',
        PAYLOAD,
        sign(PAYLOAD, 'whsec_another_secret'),
      ],
      [
        'a signature whose timestamp is one hour old',
        PAYLOAD,
        sign(PAYLOAD, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600),
      ],
      ['a malformed header', PAYLOAD, 'not-a-stripe-signature'],
    ])('refuses %s', (_name, body, signature) => {
      expect(() =>
        clientWith().constructEvent(
          Buffer.from(body),
          signature,
          WEBHOOK_SECRET,
        ),
      ).toThrow(Stripe.errors.StripeSignatureVerificationError);
    });
  });

  describe('createPaymentIntent', () => {
    it('forwards the order idempotency key to Stripe', async () => {
      const intent = { id: 'pi_1', client_secret: 'pi_1_secret' };
      const create = jest
        .spyOn(
          Object.getPrototypeOf(
            signer.paymentIntents,
          ) as Stripe.PaymentIntentResource,
          'create',
        )
        .mockResolvedValue(intent as Stripe.Response<Stripe.PaymentIntent>);
      const params: Stripe.PaymentIntentCreateParams = {
        amount: 3998,
        currency: 'usd',
        metadata: { orderId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      };

      await expect(
        clientWith().createPaymentIntent(params, {
          idempotencyKey: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        }),
      ).resolves.toBe(intent);
      expect(create).toHaveBeenCalledWith(params, {
        idempotencyKey: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      });
    });
  });

  describe('cancelPaymentIntent', () => {
    it('cancels the Payment Intent with that id', async () => {
      const intent = { id: 'pi_1', status: 'canceled' };
      const cancel = jest
        .spyOn(
          Object.getPrototypeOf(
            signer.paymentIntents,
          ) as Stripe.PaymentIntentResource,
          'cancel',
        )
        .mockResolvedValue(intent as Stripe.Response<Stripe.PaymentIntent>);

      await expect(clientWith().cancelPaymentIntent('pi_1')).resolves.toBe(
        intent,
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith('pi_1');
    });
  });

  describe('refundPaymentIntent', () => {
    it('refunds the whole Payment Intent under a key fixed by its id', async () => {
      const refund = { id: 're_1', payment_intent: 'pi_1' };
      const create = jest
        .spyOn(
          Object.getPrototypeOf(signer.refunds) as Stripe.RefundResource,
          'create',
        )
        .mockResolvedValue(refund as Stripe.Response<Stripe.Refund>);
      const client = clientWith();

      await expect(client.refundPaymentIntent('pi_1')).resolves.toBe(refund);
      await client.refundPaymentIntent('pi_1');

      expect(create).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenNthCalledWith(
        1,
        { payment_intent: 'pi_1' },
        { idempotencyKey: 'refund-pi_1' },
      );
      expect(create).toHaveBeenNthCalledWith(
        2,
        { payment_intent: 'pi_1' },
        { idempotencyKey: 'refund-pi_1' },
      );
    });
  });

  describe('retrieveRefund', () => {
    it('reads the refund with that id', async () => {
      const refund = { id: 're_1', status: 'failed' };
      const retrieve = jest
        .spyOn(
          Object.getPrototypeOf(signer.refunds) as Stripe.RefundResource,
          'retrieve',
        )
        .mockResolvedValue(refund as Stripe.Response<Stripe.Refund>);

      await expect(clientWith().retrieveRefund('re_1')).resolves.toBe(refund);
      expect(retrieve.mock.calls).toEqual([['re_1']]);
    });
  });

  describe('retrievePaymentIntent', () => {
    it('reads the intent Stripe holds under that id', async () => {
      const intent = { id: 'pi_1', status: 'processing' };
      const retrieve = jest
        .spyOn(
          Object.getPrototypeOf(
            signer.paymentIntents,
          ) as Stripe.PaymentIntentResource,
          'retrieve',
        )
        .mockResolvedValue(intent as Stripe.Response<Stripe.PaymentIntent>);

      await expect(clientWith().retrievePaymentIntent('pi_1')).resolves.toBe(
        intent,
      );
      expect(retrieve.mock.calls).toEqual([['pi_1']]);
    });
  });

  describe('isPaymentRefunded', () => {
    it.each([
      ['a payment that is still whole', { amount_refunded: 0 }, false],
      ['a payment returned in part', { amount_refunded: 1 }, true],
      ['a payment with no charge', null, false],
    ])('answers for %s', async (_case, charge, refunded) => {
      const retrieve = jest
        .spyOn(
          Object.getPrototypeOf(
            signer.paymentIntents,
          ) as Stripe.PaymentIntentResource,
          'retrieve',
        )
        .mockResolvedValue({
          id: 'pi_1',
          latest_charge: charge,
        } as Stripe.Response<Stripe.PaymentIntent>);

      await expect(clientWith().isPaymentRefunded('pi_1')).resolves.toBe(
        refunded,
      );
      expect(retrieve.mock.calls).toEqual([
        ['pi_1', { expand: ['latest_charge'] }],
      ]);
    });
  });

  describe('isAmountRefused', () => {
    it.each(['amount_too_small', 'amount_too_large'])(
      'recognises %s',
      (code) => {
        expect(
          isAmountRefused(
            new Stripe.errors.StripeInvalidRequestError({
              type: 'invalid_request_error',
              code,
              message: 'Amount must be at least $0.50 usd',
            }),
          ),
        ).toBe(true);
      },
    );

    it.each([
      [
        'another refusal',
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'parameter_invalid_integer',
          message: 'Invalid integer',
        }),
      ],
      ['a network failure', new Error('socket hang up')],
      ['a value that is not an error', { code: 'amount_too_small' }],
    ])('does not match %s', (_name, error) => {
      expect(isAmountRefused(error)).toBe(false);
    });
  });

  describe('isAlreadyRefunded', () => {
    it('recognises Stripe reporting the charge already refunded', () => {
      const error = new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'charge_already_refunded',
        message: 'Charge ch_1 has already been refunded.',
      });

      expect(isAlreadyRefunded(error)).toBe(true);
    });

    it.each([
      [
        'another Stripe error',
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'charge_disputed',
          message: 'Charge ch_1 has been charged back.',
        }),
      ],
      ['a network failure', new Error('socket hang up')],
      ['a value that is not an error', { code: 'charge_already_refunded' }],
    ])('does not treat %s as a finished refund', (_name, error) => {
      expect(isAlreadyRefunded(error)).toBe(false);
    });
  });

  describe('isRefusedByStripe', () => {
    it('recognises a request Stripe will never accept', () => {
      const error = new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'charge_disputed',
        message: 'Charge ch_1 has been charged back.',
      });

      expect(isRefusedByStripe(error)).toBe(true);
    });

    it.each([
      [
        'a lost connection',
        new Stripe.errors.StripeConnectionError({
          message: 'socket hang up',
        }),
      ],
      [
        'a rate limit',
        new Stripe.errors.StripeRateLimitError({
          type: 'invalid_request_error',
          message: 'Too many requests',
        }),
      ],
      [
        'an outage',
        new Stripe.errors.StripeAPIError({
          type: 'api_error',
          message: 'Stripe unavailable',
        }),
      ],
      ['an error from elsewhere', new Error('boom')],
      ['a value that is not an error', { type: 'StripeInvalidRequestError' }],
    ])('leaves %s to a retry', (_name, error) => {
      expect(isRefusedByStripe(error)).toBe(false);
    });
  });

  describe('createPaymentLink', () => {
    it('creates the Payment Link with the given parameters', async () => {
      const link = { id: 'plink_1', url: 'https://buy.stripe.com/test' };
      const create = jest
        .spyOn(
          Object.getPrototypeOf(
            signer.paymentLinks,
          ) as Stripe.PaymentLinkResource,
          'create',
        )
        .mockResolvedValue(link as Stripe.Response<Stripe.PaymentLink>);
      const params: Stripe.PaymentLinkCreateParams = {
        line_items: [
          {
            price_data: {
              currency: 'usd',
              product_data: { name: 'Classic Crew' },
              unit_amount: 1999,
            },
            quantity: 2,
          },
        ],
        metadata: {
          skuId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          quantity: '2',
        },
      };

      await expect(clientWith().createPaymentLink(params)).resolves.toBe(link);
      expect(create).toHaveBeenCalledWith(params);
    });
  });

  describe('setPaymentLinkActive', () => {
    it.each([true, false])(
      'sets the Payment Link active: %s',
      async (active) => {
        const link = { id: 'plink_1', active };
        const update = jest
          .spyOn(
            Object.getPrototypeOf(
              signer.paymentLinks,
            ) as Stripe.PaymentLinkResource,
            'update',
          )
          .mockResolvedValue(link as Stripe.Response<Stripe.PaymentLink>);

        await expect(
          clientWith().setPaymentLinkActive('plink_1', active),
        ).resolves.toBe(link);
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('plink_1', { active });
      },
    );
  });
});
