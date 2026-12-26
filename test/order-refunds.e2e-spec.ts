import type { INestApplication } from '@nestjs/common';
import type { User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import Stripe from 'stripe';

import { PAYMENT_REFUND_QUEUE } from '../src/notifications/payment-refund/payment-refund.queue';
import { RECONCILIATION_QUEUE } from '../src/notifications/reconciliation/reconciliation.queue';
import { REFUND_EMAIL_QUEUE } from '../src/notifications/refund-email/refund-email.queue';
import { REVIEW_ALERT_QUEUE } from '../src/notifications/review-alert/review-alert.queue';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createClient,
  createManager,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { runScan, settleQueues } from './support/queues';
import { resetRateLimit } from './support/rate-limit';
import {
  constructEvent,
  paymentIntentEvent,
  postStripeEvent,
} from './support/stripe-events';

describe('The refund of an order (e2e)', () => {
  const createPaymentLink = jest.fn();
  const createPaymentIntent = jest.fn();
  const cancelPaymentIntent = jest.fn();
  const setPaymentLinkActive = jest.fn();
  const refundPaymentIntent = jest.fn();
  const retrieveRefund = jest.fn();
  const sendMail = jest.fn();
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = (await createTestApp({
      mail: { send: sendMail },
      stripe: {
        createPaymentLink,
        createPaymentIntent,
        cancelPaymentIntent,
        setPaymentLinkActive,
        refundPaymentIntent,
        retrieveRefund,
        constructEvent,
      },
    })) as INestApplication<App>;
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    resetRateLimit(app);
    jest.resetAllMocks();
    createPaymentIntent.mockResolvedValue({
      id: 'pi_order',
      client_secret: 'pi_order_secret_test',
    });
    refundPaymentIntent.mockResolvedValue({
      id: 're_order',
      status: 'succeeded',
    });
    sendMail.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await truncateAll(prisma);
    await app.close();
  });

  const login = async (user: User): Promise<string> => {
    const response = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ email: user.email, password: KNOWN_PASSWORD })
      .expect(200);

    return (response.body as { accessToken: string }).accessToken;
  };

  // Two units at 19.99, so the payment is 3998 cents. The intent is pi_order.
  const placeOrder = async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 10,
    });
    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    const response = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (response.body as { id: string }).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    return { client, token, sku, orderId };
  };

  const settleRefunds = () =>
    settleQueues(
      app,
      RECONCILIATION_QUEUE,
      PAYMENT_REFUND_QUEUE,
      REFUND_EMAIL_QUEUE,
      REVIEW_ALERT_QUEUE,
    );

  it('tries to refund a disputed payment once and tells the managers', async () => {
    await createManager(prisma, { email: 'mia@example.com' });
    const { sku, orderId } = await placeOrder();
    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 0 },
    });
    refundPaymentIntent.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'charge_disputed',
        message: 'Charge ch_order has been charged back.',
      }),
    );

    await postStripeEvent(
      app,
      paymentIntentEvent(orderId, 'pi_order', 3998),
    ).expect(204);
    await settleRefunds();
    await runScan(app);
    await settleRefunds();

    expect(refundPaymentIntent.mock.calls).toEqual([['pi_order']]);
    const stored = await prisma.stripeWebhookEvent.findFirstOrThrow();
    expect(stored).toMatchObject({
      orderId,
      refundedAt: null,
      reviewRequiredAt: expect.any(Date) as Date,
      errorMessage: expect.stringMatching(
        /Insufficient stock.*Stripe refused the refund: charge_disputed$/,
      ) as string,
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'mia@example.com',
        subject: 'A payment needs review',
      }),
    );
  });
});
