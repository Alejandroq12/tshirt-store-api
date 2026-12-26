import type { INestApplication } from '@nestjs/common';
import { OrderStatus, type User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import Stripe from 'stripe';

import { CancellationAlertProducer } from '../src/notifications/cancellation-alert/cancellation-alert.producer';
import { CANCELLATION_ALERT_QUEUE } from '../src/notifications/cancellation-alert/cancellation-alert.queue';
import { PaymentRefundProducer } from '../src/notifications/payment-refund/payment-refund.producer';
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
  checkoutSessionEvent,
  constructEvent,
  paymentIntentEvent,
  postStripeEvent,
  repeatOf,
} from './support/stripe-events';

describe('The refund of an order (e2e)', () => {
  const createPaymentLink = jest.fn();
  const createPaymentIntent = jest.fn();
  const cancelPaymentIntent = jest.fn();
  const setPaymentLinkActive = jest.fn();
  const refundPaymentIntent = jest.fn();
  const retrieveRefund = jest.fn();
  const isPaymentRefunded = jest.fn();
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
        isPaymentRefunded,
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

  const payOrder = async () => {
    const order = await placeOrder();
    const event = paymentIntentEvent(order.orderId, 'pi_order', 3998);
    await postStripeEvent(app, event).expect(204);

    return { ...order, event };
  };

  const moveTo = (status: string, token: string, orderId: string) =>
    request(app.getHttpServer())
      .patch(`/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status });

  const stockOf = async (skuId: string) =>
    (await prisma.productSku.findUniqueOrThrow({ where: { id: skuId } }))
      .stockQuantity;

  const refundEmails = () =>
    sendMail.mock.calls
      .map(
        ([message]: [{ to: string; subject: string; text: string }]) => message,
      )
      .filter(({ subject }) => subject === 'Your payment was refunded');

  const settleRefunds = () =>
    settleQueues(
      app,
      RECONCILIATION_QUEUE,
      PAYMENT_REFUND_QUEUE,
      REFUND_EMAIL_QUEUE,
      REVIEW_ALERT_QUEUE,
      CANCELLATION_ALERT_QUEUE,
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

  it.each([OrderStatus.PAID, OrderStatus.PROCESSING])(
    'returns the money of a cancelled %s order once, across a replay, a scan and a second cancellation',
    async (status) => {
      const { client, token, sku, orderId, event } = await payOrder();
      if (status === OrderStatus.PROCESSING) {
        const managerToken = await login(await createManager(prisma));
        await moveTo('processing', managerToken, orderId).expect(200);
      }
      await expect(stockOf(sku.id)).resolves.toBe(8);

      await moveTo('cancelled', token, orderId).expect(200);
      await settleRefunds();
      await postStripeEvent(app, event).expect(204);
      await postStripeEvent(app, repeatOf(event)).expect(204);
      await moveTo('cancelled', token, orderId).expect(409);
      await runScan(app);
      await settleRefunds();

      expect(refundPaymentIntent.mock.calls).toEqual([['pi_order']]);
      expect(cancelPaymentIntent).not.toHaveBeenCalled();
      expect(refundEmails()).toEqual([
        {
          to: client.email,
          subject: 'Your payment was refunded',
          text: expect.stringContaining(
            `Your order ${orderId} was cancelled, so we refunded your payment of 39.98 USD in full.`,
          ) as string,
        },
      ]);
      await expect(stockOf(sku.id)).resolves.toBe(10);
      await expect(
        prisma.stripeWebhookEvent.findUniqueOrThrow({
          where: { stripeEventId: event.id },
        }),
      ).resolves.toMatchObject({
        orderId,
        refundPaymentIntentId: 'pi_order',
        stripeRefundId: 're_order',
        refundedAt: expect.any(Date) as Date,
        errorMessage:
          'The client cancelled the paid order; the payment is refunded',
      });
    },
  );

  it('returns the money of a cancelled Payment Link sale through the intent of its session', async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const managerToken = await login(await createManager(prisma));
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });
    createPaymentLink.mockResolvedValue({
      id: 'plink_checkout',
      url: 'https://buy.stripe.com/test_checkout',
    });
    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    await postStripeEvent(
      app,
      checkoutSessionEvent(client.email, 'pi_session'),
    ).expect(204);
    const order = await prisma.order.findFirstOrThrow();
    expect(order.stripePaymentIntentId).toBeNull();

    await moveTo('cancelled', token, order.id).expect(200);
    await settleRefunds();

    expect(refundPaymentIntent.mock.calls).toEqual([['pi_session']]);
    expect(refundEmails()).toEqual([
      expect.objectContaining({
        to: client.email,
        text: expect.stringContaining(
          `Your order ${order.id} was cancelled, so we refunded your payment of 50.00 USD in full.`,
        ) as string,
      }),
    ]);
    await expect(stockOf(sku.id)).resolves.toBe(5);
  });

  it('refunds once when cancellations and repeated events arrive at the same time', async () => {
    const { token, sku, orderId, event } = await payOrder();
    const five = Array.from({ length: 5 });

    const [cancellations] = await Promise.all([
      Promise.all(five.map(() => moveTo('cancelled', token, orderId))),
      Promise.all(
        five.map(() => postStripeEvent(app, repeatOf(event)).expect(204)),
      ),
    ]);
    await runScan(app);
    await settleRefunds();

    expect(cancellations.map(({ status }) => status).sort()).toEqual([
      200, 409, 409, 409, 409,
    ]);
    expect(refundPaymentIntent.mock.calls).toEqual([['pi_order']]);
    expect(refundEmails()).toHaveLength(1);
    await expect(
      prisma.stripeWebhookEvent.count({
        where: { refundPaymentIntentId: { not: null } },
      }),
    ).resolves.toBe(1);
    await expect(
      prisma.stripeWebhookEvent.count({ where: { processedAt: null } }),
    ).resolves.toBe(0);
    await expect(stockOf(sku.id)).resolves.toBe(10);
  });

  it('is sent by the scan when the job of the cancellation was never enqueued', async () => {
    const { token, orderId } = await payOrder();
    const enqueue = jest
      .spyOn(app.get(PaymentRefundProducer), 'enqueue')
      .mockResolvedValueOnce(undefined);

    await moveTo('cancelled', token, orderId).expect(200);
    await settleRefunds();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(refundPaymentIntent).not.toHaveBeenCalled();
    enqueue.mockRestore();

    await runScan(app);
    await settleRefunds();

    expect(refundPaymentIntent.mock.calls).toEqual([['pi_order']]);
    expect(refundEmails()).toHaveLength(1);
  });

  const shipmentAlerts = () =>
    sendMail.mock.calls
      .map(
        ([message]: [{ to: string; subject: string; text: string }]) => message,
      )
      .filter(({ subject }) => subject === 'Do not ship a cancelled order');

  it('tells every manager once not to ship an order cancelled while it was prepared', async () => {
    const manager = await createManager(prisma, { email: 'leo@example.com' });
    await createManager(prisma, { email: 'mia@example.com' });
    const { token, orderId } = await payOrder();
    await moveTo('processing', await login(manager), orderId).expect(200);

    const response = await moveTo('cancelled', token, orderId).expect(200);
    await settleRefunds();
    await runScan(app);
    await settleRefunds();

    expect(shipmentAlerts()).toEqual([
      {
        to: 'leo@example.com, mia@example.com',
        subject: 'Do not ship a cancelled order',
        text: expect.stringMatching(
          new RegExp(`Do not ship it\\.\\n\\nOrder: ${orderId}\\n2 x `),
        ) as string,
      },
    ]);
    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    expect(stored.cancellationAlertDueAt).toBeNull();
    // Clearing the mark is not a change the client should see.
    expect(stored.updatedAt.toISOString()).toBe(
      (response.body as { updatedAt: string }).updatedAt,
    );
  });

  it('says nothing about shipping when nobody was preparing the order', async () => {
    await createManager(prisma);
    const { token, orderId } = await payOrder();

    await moveTo('cancelled', token, orderId).expect(200);
    await settleRefunds();

    expect(shipmentAlerts()).toEqual([]);
  });

  it('sends from the scan a shipment alert whose job was never enqueued', async () => {
    const managerToken = await login(await createManager(prisma));
    const { token, orderId } = await payOrder();
    await moveTo('processing', managerToken, orderId).expect(200);
    const enqueue = jest
      .spyOn(app.get(CancellationAlertProducer), 'enqueue')
      .mockResolvedValueOnce(undefined);
    await moveTo('cancelled', token, orderId).expect(200);
    await settleRefunds();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(shipmentAlerts()).toEqual([]);
    enqueue.mockRestore();

    await runScan(app);
    await settleRefunds();
    await runScan(app);
    await settleRefunds();

    expect(shipmentAlerts()).toHaveLength(1);
  });
});
