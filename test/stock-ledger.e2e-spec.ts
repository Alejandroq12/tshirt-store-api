import { randomUUID } from 'node:crypto';

import { INestApplication } from '@nestjs/common';
import { OrderStatus, type ProductSku, type User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import Stripe from 'stripe';

import { INT4_MAX } from '../src/common/validation/int4';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createClient,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { resetRateLimit } from './support/rate-limit';

interface AuthSessionBody {
  accessToken: string;
}

interface CreatedBody {
  id: string;
}

// Pins what a payment and a cancellation do to stock, the cart and the
// low-stock cycle, through the HTTP surface only, so the stock code behind
// them can change without these expectations changing.
describe('Stock effects of a payment and a cancellation (e2e)', () => {
  const signer = new Stripe('sk_test_signature_only');
  const createPaymentIntent = jest.fn();
  const refundPaymentIntent = jest.fn();
  const sendMail = jest.fn();
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = (await createTestApp({
      mail: { send: sendMail },
      stripe: {
        constructEvent: (payload: Buffer, signature: string, secret: string) =>
          signer.webhooks.constructEvent(payload, signature, secret),
        createPaymentIntent,
        createPaymentLink: jest.fn(),
        cancelPaymentIntent: jest
          .fn()
          .mockResolvedValue({ status: 'canceled' }),
        setPaymentLinkActive: jest.fn(),
        refundPaymentIntent,
        retrieveRefund: jest.fn(),
        isPaymentRefunded: jest.fn(),
      },
    })) as INestApplication<App>;
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    resetRateLimit(app);
    jest.clearAllMocks();
    createPaymentIntent.mockResolvedValue({
      id: 'pi_ledger',
      client_secret: 'pi_ledger_secret_test',
    });
    refundPaymentIntent.mockResolvedValue({
      id: 're_ledger',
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

  const postPayment = (orderId: string, amountReceived: number) => {
    const event = {
      id: `evt_${randomUUID()}`,
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'pi_ledger',
          status: 'succeeded',
          amount_received: amountReceived,
          currency: 'usd',
          metadata: { orderId },
        },
      },
    };
    const payload = JSON.stringify(event);

    return {
      event,
      response: request(app.getHttpServer())
        .post('/v1/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set(
          'Stripe-Signature',
          signer.webhooks.generateTestHeaderString({
            payload,
            secret: process.env.STRIPE_WEBHOOK_SECRET!,
          }),
        )
        .send(payload),
    };
  };

  const cancel = (token: string, orderId: string) =>
    request(app.getHttpServer())
      .patch(`/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'cancelled' });

  const stockOf = async (sku: ProductSku) =>
    prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } });

  // Product A has 5 units and one client who likes it besides the buyer;
  // product B has 10. The buyer orders 2 of A and 3 of B (80.00), then
  // raises B in the cart to 4, so payment leaves 1 of B in the cart.
  const placeTwoProductOrder = async () => {
    const buyer = await createClient(prisma);
    const interested = await createClient(prisma);
    const token = await login(buyer);
    const interestedToken = await login(interested);
    const a = await createProductWithSku(prisma, {
      isActive: true,
      price: '10.00',
      stockQuantity: 5,
    });
    const b = await createProductWithSku(prisma, {
      isActive: true,
      price: '20.00',
      stockQuantity: 10,
    });
    await prisma.productImage.create({
      data: {
        productId: a.product.id,
        url: 'https://cdn.example.com/ledger-a.webp',
        s3Key: `products/${a.product.id}/ledger-a.webp`,
        isFallback: true,
        isProductPrimary: true,
      },
    });
    for (const likeToken of [token, interestedToken]) {
      await request(app.getHttpServer())
        .patch(`/v1/products/${a.product.id}/like`)
        .set('Authorization', `Bearer ${likeToken}`)
        .send({ liked: true })
        .expect(200);
    }

    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: a.sku.id, quantity: 2 })
      .expect(201);
    const cartB = await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: b.sku.id, quantity: 3 })
      .expect(201);
    const order = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const orderId = (order.body as CreatedBody).id;
    await request(app.getHttpServer())
      .patch(`/v1/me/cart/items/${(cartB.body as CreatedBody).id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 4 })
      .expect(200);
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId })
      .expect(201);

    return { buyer, interested, token, a, b, orderId };
  };

  const waitForNotifications = async (expected: number) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const notifications = await prisma.stockNotification.findMany();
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

  it('takes paid stock from every line, settles the cart and warns only the client who did not buy', async () => {
    const { buyer, interested, a, b, orderId } = await placeTwoProductOrder();
    const before = await Promise.all([stockOf(a.sku), stockOf(b.sku)]);

    const { response } = postPayment(orderId, 8000);
    await response.expect(204);

    const [paidA, paidB] = await Promise.all([stockOf(a.sku), stockOf(b.sku)]);
    expect(paidA.stockQuantity).toBe(3);
    expect(paidB.stockQuantity).toBe(7);
    expect(paidA.updatedAt.getTime()).toBeGreaterThan(
      before[0].updatedAt.getTime(),
    );
    expect(paidB.updatedAt.getTime()).toBeGreaterThan(
      before[1].updatedAt.getTime(),
    );
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.PAID });

    const cart = await prisma.cartItem.findMany({
      where: { cart: { clientId: buyer.id } },
    });
    expect(cart.map(({ skuId, quantity }) => ({ skuId, quantity }))).toEqual([
      { skuId: b.sku.id, quantity: 1 },
    ]);

    const notifications = await waitForNotifications(1);
    expect(notifications[0]).toMatchObject({
      clientId: interested.id,
      productId: a.product.id,
      lowStockCycle: 0,
    });
    await expect(
      prisma.product.findMany({
        where: { id: { in: [a.product.id, b.product.id] } },
        select: { lowStockCycle: true },
      }),
    ).resolves.toEqual([{ lowStockCycle: 0 }, { lowStockCycle: 0 }]);
  });

  it('restores cancelled stock to every line and starts a new cycle only for the product that rose above 3', async () => {
    const { token, a, b, orderId } = await placeTwoProductOrder();
    await postPayment(orderId, 8000).response.expect(204);
    await waitForNotifications(1);
    const paid = await Promise.all([stockOf(a.sku), stockOf(b.sku)]);

    await cancel(token, orderId).expect(200);

    const [restoredA, restoredB] = await Promise.all([
      stockOf(a.sku),
      stockOf(b.sku),
    ]);
    expect(restoredA.stockQuantity).toBe(5);
    expect(restoredB.stockQuantity).toBe(10);
    expect(restoredA.updatedAt.getTime()).toBeGreaterThan(
      paid[0].updatedAt.getTime(),
    );
    expect(restoredB.updatedAt.getTime()).toBeGreaterThan(
      paid[1].updatedAt.getTime(),
    );
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.CANCELLED });
    await expect(
      prisma.product.findUniqueOrThrow({ where: { id: a.product.id } }),
    ).resolves.toMatchObject({ lowStockCycle: 1 });
    await expect(
      prisma.product.findUniqueOrThrow({ where: { id: b.product.id } }),
    ).resolves.toMatchObject({ lowStockCycle: 0 });
    await expect(prisma.stockNotification.count()).resolves.toBe(1);
  });

  it('refuses with 409 a cancellation whose restored stock would pass the int limit, changing nothing', async () => {
    const { token, a, b, orderId } = await placeTwoProductOrder();
    await postPayment(orderId, 8000).response.expect(204);
    await waitForNotifications(1);
    await prisma.productSku.update({
      where: { id: b.sku.id },
      data: { stockQuantity: INT4_MAX - 1 },
    });

    await cancel(token, orderId).expect(409);

    await expect(stockOf(a.sku)).resolves.toMatchObject({ stockQuantity: 3 });
    await expect(stockOf(b.sku)).resolves.toMatchObject({
      stockQuantity: INT4_MAX - 1,
    });
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.PAID });
    await expect(
      prisma.product.findUniqueOrThrow({ where: { id: a.product.id } }),
    ).resolves.toMatchObject({ lowStockCycle: 0 });
  });

  it('cancels and refunds a payment one line cannot serve, moving no stock on any line', async () => {
    const { buyer, a, b, orderId } = await placeTwoProductOrder();
    await prisma.productSku.update({
      where: { id: b.sku.id },
      data: { stockQuantity: 1 },
    });

    const { event, response } = postPayment(orderId, 8000);
    await response.expect(204);

    await expect(stockOf(a.sku)).resolves.toMatchObject({ stockQuantity: 5 });
    await expect(stockOf(b.sku)).resolves.toMatchObject({ stockQuantity: 1 });
    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.CANCELLED, paidAt: null });
    const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: event.id },
    });
    expect(stored).toMatchObject({ refundPaymentIntentId: 'pi_ledger' });
    expect(stored.errorMessage).toContain('Insufficient stock');

    const cart = await prisma.cartItem.findMany({
      where: { cart: { clientId: buyer.id } },
      orderBy: { quantity: 'asc' },
    });
    expect(cart.map(({ skuId, quantity }) => ({ skuId, quantity }))).toEqual([
      { skuId: a.sku.id, quantity: 2 },
      { skuId: b.sku.id, quantity: 4 },
    ]);
    await expect(prisma.stockNotification.count()).resolves.toBe(0);

    for (let attempt = 0; attempt < 400; attempt += 1) {
      const refunded = await prisma.stripeWebhookEvent.findUniqueOrThrow({
        where: { stripeEventId: event.id },
      });
      if (refunded.refundedAt) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('Expected the refund to finish');
  });
});
