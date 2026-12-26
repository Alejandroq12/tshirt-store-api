import { randomUUID } from 'node:crypto';

import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication } from '@nestjs/common';
import { OrderStatus, PaymentMethod, type User } from '@prisma/client';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types';
import Stripe from 'stripe';

import { STOCK_NOTIFICATION_QUEUE } from '../src/notifications/delivery/stock-notification.queue';
import { PAYMENT_LINK_SYNC_QUEUE } from '../src/notifications/payment-link-sync/payment-link-sync.queue';
import { PAYMENT_REFUND_QUEUE } from '../src/notifications/payment-refund/payment-refund.queue';
import { REFUND_EMAIL_QUEUE } from '../src/notifications/refund-email/refund-email.queue';
import { REVIEW_ALERT_QUEUE } from '../src/notifications/review-alert/review-alert.queue';
import {
  RECONCILIATION_QUEUE,
  SCAN_PENDING_JOB,
} from '../src/notifications/reconciliation/reconciliation.queue';
import { PaymentRefundProducer } from '../src/notifications/payment-refund/payment-refund.producer';
import { ReconciliationProducer } from '../src/notifications/reconciliation/reconciliation.producer';
import { SCAN_PAGE_SIZE } from '../src/notifications/reconciliation/reconciliation.worker';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import { allowServerError } from './support/response-check';
import {
  createClient,
  createManager,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { resetRateLimit } from './support/rate-limit';

interface AuthSessionBody {
  accessToken: string;
}

interface CreatedOrderBody {
  id: string;
}

interface CreatedIntentBody {
  id: string;
  orderId: string;
  clientSecret: string;
  amount: string;
  currency: string;
}

describe('Checkout and Stripe payments (e2e)', () => {
  const signer = new Stripe('sk_test_signature_only');
  const createPaymentLink = jest.fn();
  const createPaymentIntent = jest.fn();
  const cancelPaymentIntent = jest.fn();
  const setPaymentLinkActive = jest.fn();
  const refundPaymentIntent = jest.fn();
  const retrieveRefund = jest.fn();
  const sendMail = jest.fn();
  const constructEvent = jest.fn(
    (payload: Buffer, signature: string, secret: string) =>
      signer.webhooks.constructEvent(payload, signature, secret),
  );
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
    jest.clearAllMocks();
    createPaymentLink.mockResolvedValue({
      id: 'plink_checkout',
      url: 'https://buy.stripe.com/test_checkout',
    });
    createPaymentIntent.mockResolvedValue({
      id: 'pi_checkout',
      client_secret: 'pi_checkout_secret_test',
    });
    cancelPaymentIntent.mockResolvedValue({
      id: 'pi_checkout',
      status: 'canceled',
    });
    setPaymentLinkActive.mockResolvedValue({
      id: 'plink_checkout',
      active: false,
    });
    refundPaymentIntent.mockResolvedValue({
      id: 're_checkout',
      status: 'succeeded',
    });
    retrieveRefund.mockResolvedValue({
      id: 're_checkout',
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

    return (response.body as AuthSessionBody).accessToken;
  };

  const postWebhook = (event: object, signature?: string) => {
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
  const paymentIntentEvent = (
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

  const waitForSentNotifications = async (expected: number) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const notifications = await prisma.stockNotification.findMany({
        orderBy: [{ lowStockCycle: 'asc' }, { clientId: 'asc' }],
      });
      if (
        notifications.length === expected &&
        notifications.every(({ sentAt }) => sentAt !== null)
      ) {
        return notifications;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(`Expected ${expected} sent stock notifications`);
  };

  const waitForProcessedEvent = async (stripeEventId: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const event = await prisma.stripeWebhookEvent.findUnique({
        where: { stripeEventId },
      });
      if (event?.processedAt) return event;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(`Expected Stripe event ${stripeEventId} to be processed`);
  };

  it('isolates BullMQ keys from development', () => {
    const queue = app.get<Queue>(getQueueToken(STOCK_NOTIFICATION_QUEUE));

    expect(queue.opts.prefix).toBe('{tshirt-test}');
  });

  it('recovers a pending Stripe event through the registered BullMQ consumer', async () => {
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
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);
    const pending = await prisma.stripeWebhookEvent.create({
      data: {
        stripeEventId: event.id,
        eventType: event.type,
        payload: event,
      },
    });
    expect(pending.processedAt).toBeNull();

    const queue = app.get<Queue<Record<string, never>>>(
      getQueueToken(RECONCILIATION_QUEUE),
    );
    await queue.add(
      SCAN_PENDING_JOB,
      {},
      {
        jobId: `scan-${randomUUID()}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );

    const processed = await waitForProcessedEvent(event.id);
    expect(processed).toMatchObject({
      orderId,
      errorMessage: null,
    });
    expect(processed.processedAt).toBeInstanceOf(Date);
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.PAID });
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 8 });
  });

  it('reaches a pending event queued behind a full page of events that keep failing', async () => {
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
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    // A buyer with no account is retried for 24 hours, so these stay pending
    // and fill the first scan page ahead of the newer payment.
    await createPaymentLinkFor(sku.id);
    const stuckSince = Date.now() - 60_000;
    await prisma.stripeWebhookEvent.createMany({
      data: Array.from({ length: SCAN_PAGE_SIZE }, (_, index) => {
        const stripeEventId = `evt_stuck_${index}`;
        return {
          stripeEventId,
          eventType: 'checkout.session.completed',
          payload: {
            id: stripeEventId,
            type: 'checkout.session.completed',
            created: Math.floor(stuckSince / 1000),
            data: {
              object: {
                id: `cs_stuck_${index}`,
                payment_status: 'paid',
                payment_link: 'plink_checkout',
                payment_intent: `pi_stuck_${index}`,
                amount_total: 5000,
                currency: 'usd',
                customer_details: { email: `nobody-${index}@example.com` },
              },
            },
          },
          createdAt: new Date(stuckSince + index),
        };
      }),
    });
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);
    await prisma.stripeWebhookEvent.create({
      data: {
        stripeEventId: event.id,
        eventType: event.type,
        payload: event,
      },
    });

    const queue = app.get<Queue<Record<string, never>>>(
      getQueueToken(RECONCILIATION_QUEUE),
    );
    await queue.add(
      SCAN_PENDING_JOB,
      {},
      {
        jobId: `scan-${randomUUID()}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );

    await waitForProcessedEvent(event.id);
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.PAID });
    await expect(
      prisma.stripeWebhookEvent.count({ where: { processedAt: null } }),
    ).resolves.toBe(SCAN_PAGE_SIZE);
  });

  it('runs cart to order to Payment Intent to one idempotent stock decrement', async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '19.99',
      stockQuantity: 10,
    });

    const cartItem = await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const order = orderResponse.body as CreatedOrderBody;

    await request(app.getHttpServer())
      .patch(`/v1/me/cart/items/${(cartItem.body as { id: string }).id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 5 })
      .expect(200);

    const intentResponse = await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId: order.id })
      .expect(201);
    const intent = intentResponse.body as CreatedIntentBody;

    expect(intent).toEqual({
      id: 'pi_checkout',
      orderId: order.id,
      clientSecret: 'pi_checkout_secret_test',
      amount: '39.98',
      currency: 'USD',
    });
    expect(createPaymentIntent).toHaveBeenCalledWith(
      {
        amount: 3998,
        currency: 'usd',
        metadata: { orderId: order.id },
        payment_method_types: ['card'],
      },
      { idempotencyKey: order.id },
    );
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId: order.id })
      .expect(409);
    expect(createPaymentIntent).toHaveBeenCalledTimes(1);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 10 });

    const event = paymentIntentEvent(order.id, intent.id, 3998);
    await postWebhook(event).expect(204);

    const paidOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    const paidSku = await prisma.productSku.findUniqueOrThrow({
      where: { id: sku.id },
    });
    const reconciledItem = await prisma.cartItem.findFirstOrThrow({
      where: { cart: { clientId: client.id }, skuId: sku.id },
    });
    const storedEvent = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: event.id },
    });

    expect(paidOrder).toMatchObject({
      status: OrderStatus.PAID,
      stripePaymentIntentId: intent.id,
    });
    expect(paidOrder.paidAt).toBeInstanceOf(Date);
    expect(paidSku.stockQuantity).toBe(8);
    expect(reconciledItem.quantity).toBe(3);
    expect(storedEvent).toMatchObject({
      orderId: order.id,
      errorMessage: null,
    });
    expect(storedEvent.processedAt).toBeInstanceOf(Date);

    await postWebhook(event).expect(204);

    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 8 });
    await expect(
      prisma.cartItem.findFirstOrThrow({
        where: { cart: { clientId: client.id }, skuId: sku.id },
      }),
    ).resolves.toMatchObject({ quantity: 3 });
  });

  it('delivers one queued email per eligible client and low-stock cycle', async () => {
    const manager = await createManager(prisma);
    const buyer = await createClient(prisma, { email: 'buyer@example.com' });
    const interested = await createClient(prisma, {
      email: 'interested@example.com',
    });
    const managerToken = await login(manager);
    const buyerToken = await login(buyer);
    const interestedToken = await login(interested);
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 5,
    });
    const imageUrl = 'https://cdn.example.com/classic-crew.webp';
    await prisma.productImage.create({
      data: {
        productId: product.id,
        url: imageUrl,
        s3Key: `products/${product.id}/classic-crew.webp`,
        isFallback: true,
        isProductPrimary: true,
      },
    });

    for (const token of [buyerToken, interestedToken]) {
      await request(app.getHttpServer())
        .patch(`/v1/products/${product.id}/like`)
        .set('Authorization', `Bearer ${token}`)
        .send({ liked: true })
        .expect(200);
    }

    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ skuId: sku.id, quantity: 3 })
      .expect(201);
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ orderId })
      .expect(201);
    await postWebhook(paymentIntentEvent(orderId, 'pi_checkout', 5997)).expect(
      204,
    );

    const firstCycle = await waitForSentNotifications(1);
    expect(firstCycle[0]).toMatchObject({
      clientId: interested.id,
      productId: product.id,
      lowStockCycle: 0,
      stockAtSend: 2,
    });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: interested.email,
        html: expect.stringContaining(imageUrl) as string,
      }),
    );

    await request(app.getHttpServer())
      .patch(`/v1/skus/${sku.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ stockQuantity: 1 })
      .expect(200);
    await expect(prisma.stockNotification.count()).resolves.toBe(1);

    await request(app.getHttpServer())
      .patch(`/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ status: 'cancelled' })
      .expect(200);
    // A paid order's money goes back through Stripe by hand.
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    await expect(
      prisma.product.findUniqueOrThrow({ where: { id: product.id } }),
    ).resolves.toMatchObject({ lowStockCycle: 1 });

    await request(app.getHttpServer())
      .patch(`/v1/skus/${sku.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ stockQuantity: 3 })
      .expect(200);

    const allCycles = await waitForSentNotifications(3);
    expect(
      allCycles.map(({ clientId, lowStockCycle }) => ({
        clientId,
        lowStockCycle,
      })),
    ).toEqual([
      { clientId: interested.id, lowStockCycle: 0 },
      ...[buyer.id, interested.id]
        .sort()
        .map((clientId) => ({ clientId, lowStockCycle: 1 })),
    ]);
    expect(
      sendMail.mock.calls
        .map(([message]: [{ to: string }]) => message.to)
        .sort(),
    ).toEqual([buyer.email, interested.email, interested.email].sort());
  });

  it('warns no one about a product that is not active but keeps its cycle', async () => {
    const manager = await createManager(prisma);
    const interested = await createClient(prisma, {
      email: 'interested@example.com',
    });
    const managerToken = await login(manager);
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: false,
      stockQuantity: 5,
    });
    // The like predates the deactivation; clients cannot like it now.
    await prisma.productLike.create({
      data: { clientId: interested.id, productId: product.id },
    });

    await request(app.getHttpServer())
      .patch(`/v1/skus/${sku.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ stockQuantity: 2 })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/skus/${sku.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ stockQuantity: 8 })
      .expect(200);

    await expect(prisma.stockNotification.count()).resolves.toBe(0);
    await expect(
      prisma.product.findUniqueOrThrow({ where: { id: product.id } }),
    ).resolves.toMatchObject({ lowStockCycle: 1 });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('starts a new low-stock cycle when a new SKU restocks the product', async () => {
    const manager = await createManager(prisma);
    const interested = await createClient(prisma, {
      email: 'interested@example.com',
    });
    const managerToken = await login(manager);
    const interestedToken = await login(interested);
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 5,
    });
    await prisma.productImage.create({
      data: {
        productId: product.id,
        url: 'https://cdn.example.com/classic-crew.webp',
        s3Key: `products/${product.id}/classic-crew.webp`,
        isFallback: true,
        isProductPrimary: true,
      },
    });
    await request(app.getHttpServer())
      .patch(`/v1/products/${product.id}/like`)
      .set('Authorization', `Bearer ${interestedToken}`)
      .send({ liked: true })
      .expect(200);

    await request(app.getHttpServer())
      .patch(`/v1/skus/${sku.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ stockQuantity: 2 })
      .expect(200);
    await waitForSentNotifications(1);

    const created = await request(app.getHttpServer())
      .post('/v1/skus')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        productId: product.id,
        skuCode: `RESTOCK-${randomUUID()}`,
        size: 'L',
        color: 'red',
        price: '19.99',
        stockQuantity: 20,
      })
      .expect(201);
    await expect(
      prisma.product.findUniqueOrThrow({ where: { id: product.id } }),
    ).resolves.toMatchObject({ lowStockCycle: 1 });

    await request(app.getHttpServer())
      .patch(`/v1/skus/${(created.body as { id: string }).id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ stockQuantity: 1 })
      .expect(200);

    const cycles = await waitForSentNotifications(2);
    expect(
      cycles.map(({ clientId, lowStockCycle }) => ({
        clientId,
        lowStockCycle,
      })),
    ).toEqual([
      { clientId: interested.id, lowStockCycle: 0 },
      { clientId: interested.id, lowStockCycle: 1 },
    ]);
  });

  describe('a pending low-stock warning at send time', () => {
    // The pending row is written directly and handed to the worker by a scan,
    // so every change below lands before the worker reads it.
    const setUpPendingWarning = async () => {
      const manager = await createManager(prisma);
      const interested = await createClient(prisma, {
        email: 'interested@example.com',
      });
      const managerToken = await login(manager);
      const interestedToken = await login(interested);
      const { product, sku } = await createProductWithSku(prisma, {
        isActive: true,
        stockQuantity: 2,
      });
      await prisma.productImage.create({
        data: {
          productId: product.id,
          url: 'https://cdn.example.com/classic-crew.webp',
          s3Key: `products/${product.id}/classic-crew.webp`,
          isFallback: true,
          isProductPrimary: true,
        },
      });
      await request(app.getHttpServer())
        .patch(`/v1/products/${product.id}/like`)
        .set('Authorization', `Bearer ${interestedToken}`)
        .send({ liked: true })
        .expect(200);
      const notification = await prisma.stockNotification.create({
        data: {
          clientId: interested.id,
          productId: product.id,
          lowStockCycle: product.lowStockCycle,
        },
      });

      return {
        managerToken,
        interested,
        interestedToken,
        product,
        sku,
        notification,
      };
    };

    const runScan = async () => {
      const queue = app.get<Queue<Record<string, never>>>(
        getQueueToken(RECONCILIATION_QUEUE),
      );
      await queue.add(
        SCAN_PENDING_JOB,
        {},
        {
          jobId: `scan-${randomUUID()}`,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    };

    const waitForSettled = async (id: string) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const row = await prisma.stockNotification.findUniqueOrThrow({
          where: { id },
        });
        if (row.sentAt || row.droppedAt) return row;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      throw new Error(`Expected stock notification ${id} to be settled`);
    };

    const expectDropped = async (id: string, dropReason: string) => {
      await runScan();
      const row = await waitForSettled(id);

      expect(row).toMatchObject({
        sentAt: null,
        stockAtSend: null,
        dropReason,
      });
      expect(row.droppedAt).toBeInstanceOf(Date);
      expect(sendMail).not.toHaveBeenCalled();
    };

    it('drops it when the product was deactivated', async () => {
      const { managerToken, product, notification } =
        await setUpPendingWarning();
      await request(app.getHttpServer())
        .patch(`/v1/products/${product.id}`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ status: 'inactive' })
        .expect(200);

      await expectDropped(notification.id, 'PRODUCT_UNAVAILABLE');
    });

    it('drops it when the product was retired', async () => {
      const { managerToken, product, notification } =
        await setUpPendingWarning();
      await request(app.getHttpServer())
        .patch(`/v1/products/${product.id}`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ status: 'retired' })
        .expect(200);

      await expectDropped(notification.id, 'PRODUCT_UNAVAILABLE');
    });

    it('drops it when the client no longer likes the product', async () => {
      const { interestedToken, product, notification } =
        await setUpPendingWarning();
      await request(app.getHttpServer())
        .patch(`/v1/products/${product.id}/like`)
        .set('Authorization', `Bearer ${interestedToken}`)
        .send({ liked: false })
        .expect(200);

      await expectDropped(notification.id, 'NOT_LIKED');
    });

    it('drops it when the client bought the product', async () => {
      const { interestedToken, sku, notification } =
        await setUpPendingWarning();
      await request(app.getHttpServer())
        .post('/v1/me/cart/items')
        .set('Authorization', `Bearer ${interestedToken}`)
        .send({ skuId: sku.id, quantity: 1 })
        .expect(201);
      const orderResponse = await request(app.getHttpServer())
        .post('/v1/orders')
        .set('Authorization', `Bearer ${interestedToken}`)
        .expect(201);
      const orderId = (orderResponse.body as CreatedOrderBody).id;
      await request(app.getHttpServer())
        .post('/v1/payment-intents')
        .set('Authorization', `Bearer ${interestedToken}`)
        .send({ orderId })
        .expect(201);
      await postWebhook(
        paymentIntentEvent(orderId, 'pi_checkout', 1999),
      ).expect(204);
      await expect(
        prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
      ).resolves.toMatchObject({ status: OrderStatus.PAID });

      await expectDropped(notification.id, 'PURCHASED');
    });

    it('drops it when total stock is above 3 again', async () => {
      const { managerToken, sku, notification } = await setUpPendingWarning();
      await request(app.getHttpServer())
        .patch(`/v1/skus/${sku.id}`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ stockQuantity: 8 })
        .expect(200);

      await expectDropped(notification.id, 'RESTOCKED');
    });

    it('drops it without retrying when SMTP refuses the recipient for good', async () => {
      const { notification } = await setUpPendingWarning();
      sendMail.mockRejectedValue(
        Object.assign(new Error('550 5.1.1 Recipient address rejected'), {
          code: 'EENVELOPE',
          command: 'RCPT TO',
          responseCode: 550,
        }),
      );

      await runScan();
      const row = await waitForSettled(notification.id);

      expect(row).toMatchObject({
        sentAt: null,
        dropReason: 'RECIPIENT_REFUSED',
      });
      expect(row.droppedAt).toBeInstanceOf(Date);
      expect(sendMail).toHaveBeenCalledTimes(1);

      await runScan();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('keeps retrying when SMTP refuses the sender with the same code', async () => {
      const { notification } = await setUpPendingWarning();
      sendMail.mockRejectedValue(
        Object.assign(new Error('550 5.7.1 Sender address rejected'), {
          code: 'EENVELOPE',
          command: 'MAIL FROM',
          responseCode: 550,
        }),
      );
      const queue = app.get<Queue>(getQueueToken(STOCK_NOTIFICATION_QUEUE));

      await runScan();
      let state = 'unknown';
      for (
        let attempt = 0;
        attempt < 200 && state !== 'delayed';
        attempt += 1
      ) {
        const job = await queue.getJob(notification.id);
        state = job ? await job.getState() : 'missing';
        if (state !== 'delayed') {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }

      // Delayed is BullMQ waiting to run the next attempt.
      expect(state).toBe('delayed');
      await expect(
        prisma.stockNotification.findUniqueOrThrow({
          where: { id: notification.id },
        }),
      ).resolves.toMatchObject({ sentAt: null, droppedAt: null });
      await queue.remove(notification.id);
    });

    it('sends it once when the audience still holds', async () => {
      const { interested, notification } = await setUpPendingWarning();

      await runScan();
      const row = await waitForSettled(notification.id);

      expect(row).toMatchObject({ droppedAt: null, dropReason: null });
      expect(row.sentAt).toBeInstanceOf(Date);
      expect(row.stockAtSend).toBe(2);

      await runScan();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: interested.email }),
      );
    });
  });

  it('creates a paid Payment Link order only from the webhook and leaves the cart unchanged', async () => {
    const manager = await createManager(prisma);
    const client = await createClient(prisma, { email: 'buyer@example.com' });
    const managerToken = await login(manager);
    const clientToken = await login(client);
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });

    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ skuId: sku.id, quantity: 4 })
      .expect(201);

    const linkResponse = await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);

    expect(linkResponse.body).toMatchObject({
      skuId: sku.id,
      quantity: 2,
      url: 'https://buy.stripe.com/test_checkout',
    });
    await expect(prisma.order.count()).resolves.toBe(0);

    await prisma.productSku.update({
      where: { id: sku.id },
      data: { price: '30.00' },
    });

    const event = {
      id: `evt_${randomUUID()}`,
      type: 'checkout.session.completed',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: `cs_${randomUUID()}`,
          payment_link: 'plink_checkout',
          payment_status: 'paid',
          amount_total: 5000,
          currency: 'usd',
          customer_details: { email: client.email.toUpperCase() },
        },
      },
    };
    await postWebhook(event).expect(204);

    const order = await prisma.order.findFirstOrThrow({
      where: { clientId: client.id },
      include: { items: true },
    });
    const currentSku = await prisma.productSku.findUniqueOrThrow({
      where: { id: sku.id },
    });
    const cartItem = await prisma.cartItem.findFirstOrThrow({
      where: { cart: { clientId: client.id }, skuId: sku.id },
    });

    expect(order).toMatchObject({
      status: OrderStatus.PAID,
      paymentMethod: PaymentMethod.PAYMENT_LINK,
      stripeCheckoutSessionId: event.data.object.id,
      stripePaymentIntentId: null,
    });
    expect(order.totalAmount.toFixed(2)).toBe('50.00');
    expect(order.items).toHaveLength(1);
    expect(order.items[0]).toMatchObject({
      productId: product.id,
      skuId: sku.id,
      quantity: 2,
    });
    expect(order.items[0].unitPrice.toFixed(2)).toBe('25.00');
    expect(order.items[0].lineTotal.toFixed(2)).toBe('50.00');
    expect(currentSku.stockQuantity).toBe(3);
    expect(cartItem.quantity).toBe(4);
  });

  it('deactivates the Stripe Payment Link when its local row cannot be stored', async () => {
    const manager = await createManager(prisma);
    const managerToken = await login(manager);
    const { sku } = await createProductWithSku(prisma, { isActive: true });
    // payment_links.url is varchar(500), so the insert fails after Stripe
    // has created the link.
    createPaymentLink.mockResolvedValueOnce({
      id: 'plink_unsaved',
      url: `https://buy.stripe.com/${'x'.repeat(500)}`,
    });
    allowServerError();

    const response = await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: sku.id, quantity: 1 })
      .expect(500);

    expect(response.body).toEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      instance: '/v1/payment-links',
    });
    expect(setPaymentLinkActive).toHaveBeenCalledTimes(1);
    expect(setPaymentLinkActive).toHaveBeenCalledWith('plink_unsaved', false);
    await expect(prisma.paymentLink.count()).resolves.toBe(0);
  });

  const runScan = async () => {
    const queue = app.get<Queue<Record<string, never>>>(
      getQueueToken(RECONCILIATION_QUEUE),
    );
    await queue.add(
      SCAN_PENDING_JOB,
      {},
      {
        jobId: `scan-${randomUUID()}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  };

  const waitForLinkState = async (id: string, stripeActive: boolean) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const link = await prisma.paymentLink.findUniqueOrThrow({
        where: { id },
      });
      if (link.stripeActive === stripeActive) return link;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(`Expected Payment Link ${id} to be ${stripeActive}`);
  };

  // Waits for a scan and the syncs it enqueued to finish, so a later
  // assertion sees what they did. An event that keeps failing waits delayed for
  // its next attempt, so delayed reconciliation jobs are not counted.
  const runScanAndSettle = async () => {
    await runScan();
    const reconciliation = app.get<Queue>(getQueueToken(RECONCILIATION_QUEUE));
    const linkSync = app.get<Queue>(getQueueToken(PAYMENT_LINK_SYNC_QUEUE));
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const [scans, syncs] = await Promise.all([
        reconciliation.getJobCounts('waiting', 'active'),
        linkSync.getJobCounts('waiting', 'active', 'delayed'),
      ]);
      const busy = [...Object.values(scans), ...Object.values(syncs)].some(
        (count) => count > 0,
      );
      if (!busy) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error('Expected the scan and the link sync to finish');
  };

  const createLinkFor = async (skuId: string, quantity: number) => {
    const manager = await createManager(prisma);
    const managerToken = await login(manager);
    const response = await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId, quantity })
      .expect(201);

    return (response.body as { id: string }).id;
  };

  it.each<[string, (productId: string) => Promise<unknown>]>([
    [
      'retired',
      (productId: string) =>
        prisma.product.update({
          where: { id: productId },
          data: { isActive: false, deletedAt: new Date() },
        }),
    ],
    [
      'deactivated',
      (productId: string) =>
        prisma.product.update({
          where: { id: productId },
          data: { isActive: false },
        }),
    ],
    [
      'out of stock',
      (productId: string) =>
        prisma.productSku.updateMany({
          where: { productId },
          data: { stockQuantity: 0 },
        }),
    ],
  ])(
    'turns a Payment Link off once when its product is %s',
    async (_case, makeUnpurchasable) => {
      const { product, sku } = await createProductWithSku(prisma, {
        isActive: true,
        stockQuantity: 5,
      });
      const linkId = await createLinkFor(sku.id, 2);
      await expect(
        prisma.paymentLink.findUniqueOrThrow({ where: { id: linkId } }),
      ).resolves.toMatchObject({ stripeActive: true });

      await makeUnpurchasable(product.id);
      await runScan();
      await waitForLinkState(linkId, false);
      await runScanAndSettle();

      expect(setPaymentLinkActive).toHaveBeenCalledTimes(1);
      expect(setPaymentLinkActive).toHaveBeenCalledWith(
        'plink_checkout',
        false,
      );
    },
  );

  it('turns a Payment Link on again when its product is reactivated or restocked', async () => {
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 5,
    });
    const linkId = await createLinkFor(sku.id, 2);

    await prisma.product.update({
      where: { id: product.id },
      data: { isActive: false },
    });
    await runScan();
    await waitForLinkState(linkId, false);

    await prisma.product.update({
      where: { id: product.id },
      data: { isActive: true },
    });
    await runScan();
    await waitForLinkState(linkId, true);

    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 1 },
    });
    await runScan();
    await waitForLinkState(linkId, false);

    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 2 },
    });
    await runScan();
    await waitForLinkState(linkId, true);
    await runScanAndSettle();

    expect(setPaymentLinkActive.mock.calls).toEqual([
      ['plink_checkout', false],
      ['plink_checkout', true],
      ['plink_checkout', false],
      ['plink_checkout', true],
    ]);
  });

  it('keeps the stored state while Stripe cannot update the link, and syncs it on a retry', async () => {
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 5,
    });
    const linkId = await createLinkFor(sku.id, 2);
    await prisma.product.update({
      where: { id: product.id },
      data: { isActive: false },
    });
    setPaymentLinkActive.mockRejectedValue(new Error('Stripe unavailable'));

    await runScan();
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (setPaymentLinkActive.mock.calls.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(setPaymentLinkActive).toHaveBeenCalledWith('plink_checkout', false);
    await expect(
      prisma.paymentLink.findUniqueOrThrow({ where: { id: linkId } }),
    ).resolves.toMatchObject({ stripeActive: true });

    // The job's own backoff retries it 2 s later.
    setPaymentLinkActive.mockResolvedValue({
      id: 'plink_checkout',
      active: false,
    });
    await waitForLinkState(linkId, false);
  });

  const checkoutIntentEvent = (intentId: string) => ({
    id: `evt_${randomUUID()}`,
    type: 'payment_intent.succeeded',
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: intentId, status: 'succeeded', metadata: {} } },
  });

  const checkoutSessionEvent = (email: string, intentId: string) => ({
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

  const createPaymentLinkFor = async (skuId: string) => {
    const manager = await createManager(prisma);
    const managerToken = await login(manager);
    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId, quantity: 2 })
      .expect(201);
  };

  it('settles the Payment Intent Stripe emits for a Checkout Session before the session creates the order', async () => {
    const client = await createClient(prisma, {
      email: 'link-first@example.com',
    });
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });
    await createPaymentLinkFor(sku.id);
    const intentId = `pi_${randomUUID()}`;

    const intentEvent = checkoutIntentEvent(intentId);
    await postWebhook(intentEvent).expect(204);

    const settledIntent = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: intentEvent.id },
    });
    expect(settledIntent).toMatchObject({
      orderId: null,
      errorMessage:
        'Payment Intent is not associated with a local order; no business action was applied',
    });
    expect(settledIntent.processedAt).toBeInstanceOf(Date);
    await expect(prisma.order.count()).resolves.toBe(0);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 5 });

    const sessionEvent = checkoutSessionEvent(client.email, intentId);
    await postWebhook(sessionEvent).expect(204);

    await expect(
      prisma.order.findFirstOrThrow({ where: { clientId: client.id } }),
    ).resolves.toMatchObject({
      status: OrderStatus.PAID,
      paymentMethod: PaymentMethod.PAYMENT_LINK,
      stripeCheckoutSessionId: sessionEvent.data.object.id,
    });
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 3 });
    await expect(
      prisma.stripeWebhookEvent.count({ where: { processedAt: null } }),
    ).resolves.toBe(0);
  });

  it('settles the Payment Intent Stripe emits for a Checkout Session after the session created the order, decrementing stock once', async () => {
    const client = await createClient(prisma, {
      email: 'session-first@example.com',
    });
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });
    await createPaymentLinkFor(sku.id);
    const intentId = `pi_${randomUUID()}`;

    await postWebhook(checkoutSessionEvent(client.email, intentId)).expect(204);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 3 });

    const intentEvent = checkoutIntentEvent(intentId);
    await postWebhook(intentEvent).expect(204);

    const settledIntent = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: intentEvent.id },
    });
    expect(settledIntent).toMatchObject({ orderId: null });
    expect(settledIntent.processedAt).toBeInstanceOf(Date);
    await expect(prisma.order.count()).resolves.toBe(1);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 3 });
    await expect(
      prisma.stripeWebhookEvent.count({ where: { processedAt: null } }),
    ).resolves.toBe(0);
  });

  it('creates no order and moves no stock for a Checkout Session paid in another currency', async () => {
    const client = await createClient(prisma, {
      email: 'other-currency@example.com',
    });
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });
    await createPaymentLinkFor(sku.id);

    const sessionEvent = checkoutSessionEvent(
      client.email,
      `pi_${randomUUID()}`,
    );
    sessionEvent.data.object.currency = 'eur';
    await postWebhook(sessionEvent).expect(204);

    await expect(prisma.order.count()).resolves.toBe(0);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 5 });

    const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: sessionEvent.id },
    });
    expect(stored.processedAt).toBeNull();
    expect(stored.reviewRequiredAt).toBeInstanceOf(Date);
    expect(stored.errorMessage).toBe(
      'Checkout Session currency is not the store currency',
    );
  });

  it('pays the order found by its stored intent id when the succeeded event carries no order id', async () => {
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
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    const strippedEvent = paymentIntentEvent(null, 'pi_checkout', 3998);
    await postWebhook(strippedEvent).expect(204);

    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({
      status: OrderStatus.PAID,
      stripePaymentIntentId: 'pi_checkout',
    });
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 8 });
    await expect(
      prisma.stripeWebhookEvent.findUniqueOrThrow({
        where: { stripeEventId: strippedEvent.id },
      }),
    ).resolves.toMatchObject({ orderId, errorMessage: null });
  });

  // Cart, order and Payment Intent for two units of one SKU. The stubbed
  // intent is pi_checkout.
  const placeOrderWithIntent = async (token: string, skuId: string) => {
    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId, quantity: 2 })
      .expect(201);
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    return orderId;
  };

  const cancelOrder = (token: string, orderId: string) =>
    request(app.getHttpServer())
      .patch(`/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'cancelled' });

  it('cancels the Payment Intent at Stripe when its pending order is cancelled', async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 10,
    });
    const orderId = await placeOrderWithIntent(token, sku.id);

    const response = await cancelOrder(token, orderId).expect(200);

    expect(response.body).toMatchObject({ id: orderId, status: 'cancelled' });
    expect(cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(cancelPaymentIntent).toHaveBeenCalledWith('pi_checkout');
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({
      status: OrderStatus.CANCELLED,
      stripePaymentIntentId: 'pi_checkout',
    });
  });

  it('keeps the cancellation when Stripe cannot cancel the Payment Intent', async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 10,
    });
    const orderId = await placeOrderWithIntent(token, sku.id);
    cancelPaymentIntent.mockRejectedValueOnce(new Error('Stripe unavailable'));

    const response = await cancelOrder(token, orderId).expect(200);

    expect(response.body).toMatchObject({ id: orderId, status: 'cancelled' });
    expect(cancelPaymentIntent).toHaveBeenCalledTimes(1);
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.CANCELLED });
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 10 });
  });

  it('cancels the order and records a refund, moving no stock, when stock changed', async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 3,
    });

    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 1 },
    });
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);
    await postWebhook(event).expect(204);

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    expect(order).toMatchObject({
      status: OrderStatus.CANCELLED,
      paidAt: null,
      stripePaymentIntentId: 'pi_checkout',
    });
    expect(order.cancelledAt).toBeInstanceOf(Date);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 1 });
    await expect(
      prisma.cartItem.findFirstOrThrow({
        where: { cart: { clientId: client.id }, skuId: sku.id },
      }),
    ).resolves.toMatchObject({ quantity: 2 });

    const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: event.id },
    });
    expect(stored).toMatchObject({
      orderId,
      refundPaymentIntentId: 'pi_checkout',
    });
    expect(stored.processedAt).toBeInstanceOf(Date);
    expect(stored.errorMessage).toContain('Insufficient stock');
  });

  const waitForRefund = async (stripeEventId: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const event = await prisma.stripeWebhookEvent.findUnique({
        where: { stripeEventId },
      });
      if (event?.refundedAt) return event;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(`Expected the refund of Stripe event ${stripeEventId}`);
  };

  // Waits for the refund queue to go idle, so a later assertion sees every
  // Stripe call a replay or a scan could have caused.
  const settleRefunds = async () => {
    const refunds = app.get<Queue>(getQueueToken(PAYMENT_REFUND_QUEUE));
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const counts = await refunds.getJobCounts('waiting', 'active', 'delayed');
      if (Object.values(counts).every((count) => count === 0)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error('Expected the refund queue to finish');
  };

  const payOrderThatRanOutOfStock = async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 2,
    });
    const orderId = await placeOrderWithIntent(token, sku.id);
    // Another buyer took the last units after this order's intent was made.
    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 0 },
    });

    return { client, sku, orderId };
  };

  it('refunds once, cancels the order and moves no stock when a buyer pays for stock that is gone', async () => {
    const { sku, orderId } = await payOrderThatRanOutOfStock();
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

    await postWebhook(event).expect(204);
    const refunded = await waitForRefund(event.id);
    await postWebhook(event).expect(204);
    await runScan();
    await settleRefunds();

    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    expect(refundPaymentIntent).toHaveBeenCalledWith('pi_checkout');
    expect(refunded).toMatchObject({
      orderId,
      refundPaymentIntentId: 'pi_checkout',
      stripeRefundId: 're_checkout',
    });
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.CANCELLED, paidAt: null });
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 0 });
    await expect(prisma.stripeWebhookEvent.count()).resolves.toBe(1);
  });

  it('retries a refund Stripe could not make and finishes it once', async () => {
    const { orderId } = await payOrderThatRanOutOfStock();
    refundPaymentIntent.mockRejectedValueOnce(new Error('Stripe unavailable'));
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

    await postWebhook(event).expect(204);
    // The job's own backoff retries it 2 s later.
    const refunded = await waitForRefund(event.id);
    await runScan();
    await settleRefunds();

    expect(refundPaymentIntent.mock.calls).toEqual([
      ['pi_checkout'],
      ['pi_checkout'],
    ]);
    expect(refunded.stripeRefundId).toBe('re_checkout');
  });

  it('leaves events in review out of the scan until a person clears the mark', async () => {
    const { sku, event } = await setUpLinkSale(2);
    const enqueued = jest.spyOn(
      app.get(ReconciliationProducer),
      'enqueueStripeEvents',
    );
    const enqueuedRefunds = jest.spyOn(
      app.get(PaymentRefundProducer),
      'enqueue',
    );
    const review = { reviewRequiredAt: new Date() };
    const sale = await prisma.stripeWebhookEvent.create({
      data: {
        stripeEventId: event.id,
        eventType: event.type,
        payload: event,
        ...review,
      },
    });
    const refund = await prisma.stripeWebhookEvent.create({
      data: {
        stripeEventId: `evt_${randomUUID()}`,
        eventType: 'payment_intent.succeeded',
        payload: {},
        processedAt: new Date(),
        refundPaymentIntentId: 'pi_failed',
        ...review,
      },
    });

    await runScanAndSettle();
    await settleRefunds();
    expect(enqueued.mock.calls.flat(2)).not.toContain(sale.id);
    expect(enqueuedRefunds.mock.calls.flat(2)).not.toContain(refund.id);
    expect(refundPaymentIntent).not.toHaveBeenCalled();
    await expect(prisma.order.count()).resolves.toBe(0);

    await prisma.stripeWebhookEvent.updateMany({
      data: { reviewRequiredAt: null },
    });
    await runScan();
    await waitForProcessedEvent(event.id);
    await settleRefunds();

    await expect(prisma.order.count()).resolves.toBe(1);
    await expect(stockOf(sku.id)).resolves.toBe(0);
    expect(refundPaymentIntent.mock.calls).toEqual([['pi_failed']]);
    enqueued.mockRestore();
    enqueuedRefunds.mockRestore();
  });

  it('sends a refund Stripe could not pay out to review, unfinished', async () => {
    const { orderId } = await payOrderThatRanOutOfStock();
    refundPaymentIntent.mockResolvedValue({
      id: 're_failed',
      status: 'failed',
    });
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

    await postWebhook(event).expect(204);
    await settleRefunds();

    const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: event.id },
    });
    expect(stored).toMatchObject({
      refundPaymentIntentId: 'pi_checkout',
      stripeRefundId: null,
      refundedAt: null,
    });
    expect(stored.reviewRequiredAt).toBeInstanceOf(Date);
    expect(stored.errorMessage).toContain('Insufficient stock');
    expect(stored.errorMessage).toContain('Stripe refund re_failed');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('takes a payment Stripe reports as already refunded as refunded', async () => {
    const { orderId } = await payOrderThatRanOutOfStock();
    refundPaymentIntent.mockRejectedValueOnce(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'charge_already_refunded',
        message: 'Charge ch_checkout has already been refunded.',
      }),
    );
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

    await postWebhook(event).expect(204);
    const refunded = await waitForRefund(event.id);
    await settleRefunds();

    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    expect(refunded).toMatchObject({
      refundPaymentIntentId: 'pi_checkout',
      stripeRefundId: null,
    });
  });

  it('sends a recorded refund whose job never ran from the scheduled scan', async () => {
    const { orderId } = await payOrderThatRanOutOfStock();
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);
    // Stored as the webhook leaves it when the enqueue after the commit fails.
    await prisma.order.update({
      where: { id: orderId },
      data: { status: OrderStatus.CANCELLED, cancelledAt: new Date() },
    });
    await prisma.stripeWebhookEvent.create({
      data: {
        stripeEventId: event.id,
        eventType: event.type,
        payload: event,
        orderId,
        processedAt: new Date(),
        refundPaymentIntentId: 'pi_checkout',
      },
    });

    await runScan();
    await waitForRefund(event.id);

    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    expect(refundPaymentIntent).toHaveBeenCalledWith('pi_checkout');
  });

  it('refunds a payment that arrives after its pending order was cancelled', async () => {
    const client = await createClient(prisma);
    const token = await login(client);
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 10,
    });
    const orderId = await placeOrderWithIntent(token, sku.id);
    await cancelOrder(token, orderId).expect(200);
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

    await postWebhook(event).expect(204);
    const refunded = await waitForRefund(event.id);

    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    expect(refundPaymentIntent).toHaveBeenCalledWith('pi_checkout');
    expect(refunded).toMatchObject({
      orderId,
      errorMessage:
        'Payment Intent order was already cancelled; the payment is refunded',
    });
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.CANCELLED, paidAt: null });
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 10 });
  });

  it('refunds a Payment Link sale its SKU cannot serve and creates no order', async () => {
    const client = await createClient(prisma, {
      email: 'link-sold-out@example.com',
    });
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });
    await createPaymentLinkFor(sku.id);
    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 1 },
    });
    const intentId = `pi_${randomUUID()}`;
    const event = checkoutSessionEvent(client.email, intentId);

    await postWebhook(event).expect(204);
    const refunded = await waitForRefund(event.id);
    await postWebhook(event).expect(204);
    await settleRefunds();

    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    expect(refundPaymentIntent).toHaveBeenCalledWith(intentId);
    expect(refunded).toMatchObject({
      orderId: null,
      refundPaymentIntentId: intentId,
    });
    await expect(prisma.order.count()).resolves.toBe(0);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 1 });
  });

  // Stripe may report one payment with two events, each with its own id.
  const repeatOf = <Event extends { id: string }>(event: Event): Event => ({
    ...event,
    id: `evt_${randomUUID()}`,
  });

  const setStock = (skuId: string, stockQuantity: number) =>
    prisma.productSku.update({
      where: { id: skuId },
      data: { stockQuantity },
    });

  const stockOf = async (skuId: string) =>
    (await prisma.productSku.findUniqueOrThrow({ where: { id: skuId } }))
      .stockQuantity;

  const recordedRefunds = () =>
    prisma.stripeWebhookEvent.count({
      where: { refundPaymentIntentId: { not: null } },
    });

  const setUpLinkSale = async (stockQuantity: number) => {
    const client = await createClient(prisma, {
      email: 'link-repeat@example.com',
    });
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });
    await createPaymentLinkFor(sku.id);
    await setStock(sku.id, stockQuantity);
    const intentId = `pi_${randomUUID()}`;

    return { sku, event: checkoutSessionEvent(client.email, intentId) };
  };

  it('creates no order when a refunded Payment Link sale is reported again after a restock', async () => {
    const { sku, event } = await setUpLinkSale(1);
    await postWebhook(event).expect(204);
    await waitForRefund(event.id);
    await setStock(sku.id, 10);

    const repeated = repeatOf(event);
    await postWebhook(repeated).expect(204);
    const settled = await waitForProcessedEvent(repeated.id);
    await runScan();
    await settleRefunds();

    expect(settled).toMatchObject({
      orderId: null,
      refundPaymentIntentId: null,
      errorMessage:
        'Checkout Session payment was already refunded; no order was created',
    });
    await expect(prisma.order.count()).resolves.toBe(0);
    await expect(stockOf(sku.id)).resolves.toBe(10);
    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('refunds a Payment Link sale once when two events report it at the same time', async () => {
    const { sku, event } = await setUpLinkSale(1);
    const repeated = repeatOf(event);

    await Promise.all([
      postWebhook(event).expect(204),
      postWebhook(repeated).expect(204),
    ]);
    await runScan();
    await waitForProcessedEvent(event.id);
    await waitForProcessedEvent(repeated.id);
    await settleRefunds();

    await expect(prisma.order.count()).resolves.toBe(0);
    await expect(stockOf(sku.id)).resolves.toBe(1);
    await expect(recordedRefunds()).resolves.toBe(1);
    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('refunds nothing when two events at the same time report the sale of the last units', async () => {
    const { sku, event } = await setUpLinkSale(2);
    const repeated = repeatOf(event);

    await Promise.all([
      postWebhook(event).expect(204),
      postWebhook(repeated).expect(204),
    ]);
    await runScan();
    await waitForProcessedEvent(event.id);
    await waitForProcessedEvent(repeated.id);
    await settleRefunds();

    await expect(prisma.order.count()).resolves.toBe(1);
    await expect(stockOf(sku.id)).resolves.toBe(0);
    await expect(recordedRefunds()).resolves.toBe(0);
    expect(refundPaymentIntent).not.toHaveBeenCalled();
  });

  it('settles a repeated event of a cancelled and refunded order without a second refund', async () => {
    const { sku, orderId } = await payOrderThatRanOutOfStock();
    const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);
    await postWebhook(event).expect(204);
    await waitForRefund(event.id);
    await setStock(sku.id, 10);

    const repeated = repeatOf(event);
    await postWebhook(repeated).expect(204);
    const settled = await waitForProcessedEvent(repeated.id);
    await runScan();
    await settleRefunds();

    expect(settled).toMatchObject({
      orderId,
      refundPaymentIntentId: null,
      errorMessage:
        'Payment Intent was already refunded; no second refund was recorded',
    });
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.CANCELLED, paidAt: null });
    await expect(stockOf(sku.id)).resolves.toBe(10);
    await expect(recordedRefunds()).resolves.toBe(1);
    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['keeps a recent payment pending', 0, null],
    [
      'sends a payment older than 24 hours to review',
      25 * 60 * 60,
      expect.any(Date) as Date,
    ],
  ])(
    'refunds nothing for a Payment Link buyer with no client account and %s',
    async (_name, ageInSeconds, reviewRequiredAt) => {
      const { sku } = await createProductWithSku(prisma, {
        isActive: true,
        price: '25.00',
        stockQuantity: 5,
      });
      await createPaymentLinkFor(sku.id);
      await setStock(sku.id, 0);
      const event = checkoutSessionEvent(
        'nobody@example.com',
        `pi_${randomUUID()}`,
      );
      event.created -= ageInSeconds;

      await postWebhook(event).expect(204);

      const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
        where: { stripeEventId: event.id },
      });
      expect(stored).toMatchObject({
        processedAt: null,
        refundPaymentIntentId: null,
        reviewRequiredAt,
        errorMessage: 'Checkout Session cannot be matched locally',
      });
      expect(refundPaymentIntent).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'an amount other than the order total',
      { amount_received: 3997 },
      'Payment Intent amount is not the order total',
    ],
    [
      'a currency other than the store currency',
      { currency: 'eur' },
      'Payment Intent currency is not the store currency',
    ],
  ])(
    'pays nothing and sends the event to review for %s',
    async (_name, charged, message) => {
      const client = await createClient(prisma);
      const token = await login(client);
      const { sku } = await createProductWithSku(prisma, {
        isActive: true,
        stockQuantity: 5,
      });

      await request(app.getHttpServer())
        .post('/v1/me/cart/items')
        .set('Authorization', `Bearer ${token}`)
        .send({ skuId: sku.id, quantity: 2 })
        .expect(201);
      const orderResponse = await request(app.getHttpServer())
        .post('/v1/orders')
        .set('Authorization', `Bearer ${token}`)
        .expect(201);
      const orderId = (orderResponse.body as CreatedOrderBody).id;
      await request(app.getHttpServer())
        .post('/v1/payment-intents')
        .set('Authorization', `Bearer ${token}`)
        .send({ orderId })
        .expect(201);

      const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);
      Object.assign(event.data.object, charged);
      await postWebhook(event).expect(204);

      await expect(
        prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
      ).resolves.toMatchObject({ status: OrderStatus.PENDING, paidAt: null });
      await expect(
        prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
      ).resolves.toMatchObject({ stockQuantity: 5 });
      await expect(
        prisma.cartItem.findFirstOrThrow({
          where: { cart: { clientId: client.id }, skuId: sku.id },
        }),
      ).resolves.toMatchObject({ quantity: 2 });

      const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
        where: { stripeEventId: event.id },
      });
      expect(stored.processedAt).toBeNull();
      expect(stored.reviewRequiredAt).toBeInstanceOf(Date);
      expect(stored.errorMessage).toBe(message);
    },
  );

  describe('the refund email', () => {
    const waitForSettledEmail = async (stripeEventId: string) => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const event = await prisma.stripeWebhookEvent.findUniqueOrThrow({
          where: { stripeEventId },
        });
        if (event.refundEmailSettledAt) return event;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      throw new Error(`Expected the refund email of ${stripeEventId}`);
    };

    // Waits for a scan and every email it enqueued, so a later assertion sees
    // a second email if one was sent.
    const scanAndSettleEmails = async () => {
      await runScanAndSettle();
      const emails = app.get<Queue>(getQueueToken(REFUND_EMAIL_QUEUE));
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const counts = await emails.getJobCounts('waiting', 'active');
        if (Object.values(counts).every((count) => count === 0)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      throw new Error('Expected the refund email queue to finish');
    };

    const refusal = (command: string) =>
      Object.assign(new Error('550 address rejected'), {
        code: 'EENVELOPE',
        command,
        responseCode: 550,
      });

    it('reaches the client of the order once, across a replay and a scan', async () => {
      const { client, orderId } = await payOrderThatRanOutOfStock();
      const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

      await postWebhook(event).expect(204);
      const settled = await waitForSettledEmail(event.id);
      await postWebhook(event).expect(204);
      await postWebhook(repeatOf(event)).expect(204);
      await scanAndSettleEmails();

      expect(settled.refundedAt).toBeInstanceOf(Date);
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith({
        to: client.email,
        subject: 'Your payment was refunded',
        text: expect.stringMatching(
          new RegExp(`${orderId}.*39\\.98 USD.*5 to 10 business days`),
        ) as string,
      });
    });

    it('reaches the checkout email for a Payment Link sale', async () => {
      const { event } = await setUpLinkSale(1);

      await postWebhook(event).expect(204);
      await waitForSettledEmail(event.id);

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'link-repeat@example.com',
          text: expect.stringContaining('50.00 USD') as string,
        }),
      );
    });

    it.each([
      ['SMTP is down', new Error('smtp is down')],
      ['SMTP refuses the sender', refusal('MAIL FROM')],
    ])('is retried without a second refund when %s', async (_name, failure) => {
      const { orderId } = await payOrderThatRanOutOfStock();
      sendMail.mockRejectedValueOnce(failure);
      const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

      await postWebhook(event).expect(204);
      // The job's own backoff retries it 2 s later.
      await waitForSettledEmail(event.id);
      await scanAndSettleEmails();

      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    });

    it('is settled without a retry when SMTP refuses the recipient for good', async () => {
      const { orderId } = await payOrderThatRanOutOfStock();
      sendMail.mockRejectedValue(refusal('RCPT TO'));
      const event = paymentIntentEvent(orderId, 'pi_checkout', 3998);

      await postWebhook(event).expect(204);
      await waitForSettledEmail(event.id);
      await scanAndSettleEmails();

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    });

    it('is sent by the scan only for confirmed refunds that are unsettled and not in review', async () => {
      const now = new Date();
      const refunded = (name: string, state: object) => {
        const intentId = `pi_${name}`;
        const event = checkoutSessionEvent(`${name}@example.com`, intentId);

        return {
          stripeEventId: event.id,
          eventType: event.type,
          payload: event,
          processedAt: now,
          refundPaymentIntentId: intentId,
          refundedAt: now,
          ...state,
        };
      };
      const missed = refunded('missed', {});
      await prisma.stripeWebhookEvent.createMany({
        data: [
          refunded('earlier', { refundEmailSettledAt: now }),
          refunded('reviewed', { reviewRequiredAt: now }),
          missed,
        ],
      });

      await runScan();
      await waitForSettledEmail(missed.stripeEventId);
      await scanAndSettleEmails();

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'missed@example.com' }),
      );
      expect(refundPaymentIntent).not.toHaveBeenCalled();
    });
  });

  describe('the review alert', () => {
    const waitForAlerts = async (expected: number) => {
      const alerts = app.get<Queue>(getQueueToken(REVIEW_ALERT_QUEUE));
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const [unsettled, counts] = await Promise.all([
          prisma.stripeWebhookEvent.count({
            where: {
              OR: [{ reviewRequiredAt: null }, { reviewAlertSettledAt: null }],
            },
          }),
          alerts.getJobCounts('waiting', 'active', 'delayed'),
        ]);
        const idle = Object.values(counts).every((count) => count === 0);
        if (unsettled === 0 && idle) {
          expect(sendMail).toHaveBeenCalledTimes(expected);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      throw new Error('Expected every review alert to be settled');
    };

    const payTheWrongAmount = async () => {
      const token = await login(await createClient(prisma));
      const { sku } = await createProductWithSku(prisma, {
        isActive: true,
        stockQuantity: 5,
      });
      const orderId = await placeOrderWithIntent(token, sku.id);
      const event = paymentIntentEvent(orderId, 'pi_checkout', 3997);
      await postWebhook(event).expect(204);

      return { event, orderId };
    };

    beforeEach(async () => {
      await createManager(prisma, { email: 'leo@example.com' });
      await createManager(prisma, { email: 'mia@example.com' });
    });

    it('reaches every manager in one email, across a replay and a scan', async () => {
      const { event, orderId } = await payTheWrongAmount();
      await waitForAlerts(1);
      await postWebhook(event).expect(204);
      await runScanAndSettle();
      await waitForAlerts(1);

      const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
        where: { stripeEventId: event.id },
      });
      expect(sendMail).toHaveBeenCalledWith({
        to: 'leo@example.com, mia@example.com',
        subject: 'A payment needs review',
        text: [
          'A payment could not be settled and is waiting for a person.',
          '',
          'Reason: Payment Intent amount is not the order total',
          `Stripe event: ${event.id}`,
          `Order: ${orderId}`,
          `Stored event: ${stored.id}`,
        ].join('\n'),
      });
    });

    it('tells the managers, not the buyer, that Stripe could not refund', async () => {
      const { orderId } = await payOrderThatRanOutOfStock();
      refundPaymentIntent.mockResolvedValue({
        id: 're_failed',
        status: 'failed',
      });

      await postWebhook(
        paymentIntentEvent(orderId, 'pi_checkout', 3998),
      ).expect(204);
      await waitForAlerts(1);

      expect(sendMail).toHaveBeenCalledWith({
        to: 'leo@example.com, mia@example.com',
        subject: 'A payment needs review',
        text: expect.stringMatching(
          new RegExp(
            `Insufficient stock.*Stripe refund re_failed ended as failed[^]*Order: ${orderId}`,
          ),
        ) as string,
      });
    });

    it('is sent once by the scan for a payment nobody was told about', async () => {
      await prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: 'evt_before_alerts',
          eventType: 'payment_intent.succeeded',
          payload: {},
          errorMessage: 'Payment Intent amount is not the order total',
          reviewRequiredAt: new Date(),
        },
      });

      await runScan();
      await waitForAlerts(1);
      await runScanAndSettle();
      await waitForAlerts(1);

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('evt_before_alerts') as string,
        }),
      );
    });

    it('goes out again when a payment handed back returns to review', async () => {
      await payTheWrongAmount();
      await waitForAlerts(1);

      await prisma.stripeWebhookEvent.updateMany({
        data: { reviewRequiredAt: null },
      });
      await runScan();
      await waitForAlerts(2);
    });
  });

  describe('the daily check of a refund', () => {
    const DAY_MS = 24 * 60 * 60_000;
    const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

    const refunded = (name: string, refundedAt: Date, state: object = {}) => ({
      stripeEventId: `evt_${name}`,
      eventType: 'payment_intent.succeeded',
      payload: {},
      processedAt: refundedAt,
      errorMessage: 'Insufficient stock',
      refundPaymentIntentId: `pi_${name}`,
      stripeRefundId: `re_${name}`,
      refundedAt,
      refundEmailSettledAt: refundedAt,
      ...state,
    });

    // The scan, then the checks it enqueued, then the alerts those enqueued.
    const scanAndSettleChecks = async () => {
      await runScanAndSettle();
      await settleRefunds();
      const alerts = app.get<Queue>(getQueueToken(REVIEW_ALERT_QUEUE));
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const counts = await alerts.getJobCounts('waiting', 'active');
        if (Object.values(counts).every((count) => count === 0)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      throw new Error('Expected the review alert queue to finish');
    };

    it('asks Stripe once a day, and only about refunds of the last 46 days', async () => {
      await prisma.stripeWebhookEvent.createMany({
        data: [
          refunded('today', new Date()),
          refunded('checked', daysAgo(5), { refundCheckedAt: new Date() }),
          refunded('settled', daysAgo(47)),
          refunded('reviewed', daysAgo(5), { reviewRequiredAt: new Date() }),
          refunded('unnamed', daysAgo(5), { stripeRefundId: null }),
          refunded('first', daysAgo(2)),
          refunded('again', daysAgo(45), { refundCheckedAt: daysAgo(2) }),
        ],
      });

      await scanAndSettleChecks();
      await scanAndSettleChecks();

      expect(retrieveRefund.mock.calls.flat().sort()).toEqual([
        're_again',
        're_first',
      ]);
      expect(refundPaymentIntent).not.toHaveBeenCalled();
      const checked = await prisma.stripeWebhookEvent.findUniqueOrThrow({
        where: { stripeEventId: 'evt_first' },
      });
      expect(checked.refundCheckedAt).toBeInstanceOf(Date);
      expect(checked.reviewRequiredAt).toBeNull();
    });

    it('sends a refund that failed later to review, tells the managers and pays nothing twice', async () => {
      await createManager(prisma, { email: 'mia@example.com' });
      const refundedAt = daysAgo(3);
      await prisma.stripeWebhookEvent.create({
        data: refunded('returned', refundedAt),
      });
      retrieveRefund.mockResolvedValue({ id: 're_returned', status: 'failed' });

      await scanAndSettleChecks();
      await scanAndSettleChecks();

      await expect(
        prisma.stripeWebhookEvent.findUniqueOrThrow({
          where: { stripeEventId: 'evt_returned' },
        }),
      ).resolves.toMatchObject({
        stripeRefundId: 're_returned',
        refundedAt,
        reviewRequiredAt: expect.any(Date) as Date,
        reviewAlertSettledAt: expect.any(Date) as Date,
        errorMessage:
          'Insufficient stock; Stripe refund re_returned ended as failed',
      });
      expect(retrieveRefund).toHaveBeenCalledTimes(1);
      expect(refundPaymentIntent).not.toHaveBeenCalled();
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'mia@example.com',
          subject: 'A payment needs review',
        }),
      );
    });
  });

  it('enforces payment authorization, validation, conflicts and safe provider failures', async () => {
    const manager = await createManager(prisma);
    const client = await createClient(prisma);
    const otherClient = await createClient(prisma);
    const managerToken = await login(manager);
    const clientToken = await login(client);
    const otherToken = await login(otherClient);
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      stockQuantity: 1,
    });

    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .send({ skuId: sku.id, quantity: 1 })
      .expect(401);
    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ skuId: sku.id, quantity: 1 })
      .expect(403);
    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: 'not-a-uuid', quantity: 0 })
      .expect(422);

    await prisma.product.update({
      where: { id: product.id },
      data: { isActive: false },
    });
    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: sku.id, quantity: 1 })
      .expect(409);
    await prisma.product.update({
      where: { id: product.id },
      data: { isActive: true },
    });

    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    const orderResponse = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${clientToken}`)
      .expect(201);
    const orderId = (orderResponse.body as CreatedOrderBody).id;

    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ orderId })
      .expect(403);
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ orderId })
      .expect(404);

    const stockConflict = await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ orderId })
      .expect(409);
    expect(stockConflict.body).toMatchObject({
      type: 'about:blank',
      title: 'Conflict',
      status: 409,
      items: [
        {
          skuId: sku.id,
          requestedQuantity: 2,
          availableQuantity: 1,
        },
      ],
    });

    await prisma.productSku.update({
      where: { id: sku.id },
      data: { stockQuantity: 3 },
    });
    createPaymentIntent.mockRejectedValueOnce(
      new Error('private provider diagnostics'),
    );
    const providerFailure = await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ orderId })
      .expect(502);
    expect(providerFailure.body).toEqual({
      type: 'about:blank',
      title: 'Bad Gateway',
      status: 502,
      instance: '/v1/payment-intents',
    });
    expect(JSON.stringify(providerFailure.body)).not.toContain(
      'private provider diagnostics',
    );
  });

  it('rejects invalid signatures and unsupported payloads with 400', async () => {
    const invalidSignature = await postWebhook(
      paymentIntentEvent(randomUUID(), 'pi_invalid', 3998),
      'invalid',
    ).expect(400);

    expect(invalidSignature.headers['content-type']).toMatch(
      /^application\/problem\+json/,
    );
    expect(invalidSignature.body).toMatchObject({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
    });

    await postWebhook({
      id: `evt_${randomUUID()}`,
      type: 'customer.created',
      data: { object: { id: 'cus_unsupported' } },
    }).expect(400);

    await request(app.getHttpServer())
      .post('/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', 'invalid')
      .send('{"invalid"')
      .expect(400);

    await expect(prisma.stripeWebhookEvent.count()).resolves.toBe(0);
  });

  it('refuses a Payment Intent without a session or with an invalid order id, and a Payment Link for an unknown SKU or when Stripe fails', async () => {
    const manager = await createManager(prisma);
    const client = await createClient(prisma);
    const managerToken = await login(manager);
    const clientToken = await login(client);
    const { sku } = await createProductWithSku(prisma, { isActive: true });

    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .send({ orderId: randomUUID() })
      .expect(401);
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ orderId: 'not-a-uuid' })
      .expect(422);
    expect(createPaymentIntent).not.toHaveBeenCalled();

    await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: randomUUID(), quantity: 1 })
      .expect(404);
    expect(createPaymentLink).not.toHaveBeenCalled();

    createPaymentLink.mockRejectedValueOnce(
      new Error('private provider diagnostics'),
    );
    const providerFailure = await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId: sku.id, quantity: 1 })
      .expect(502);
    expect(providerFailure.body).toEqual({
      type: 'about:blank',
      title: 'Bad Gateway',
      status: 502,
      instance: '/v1/payment-links',
    });
    await expect(prisma.paymentLink.count()).resolves.toBe(0);
  });
});
