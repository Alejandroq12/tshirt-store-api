import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { type ProductSku, type User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import { PAYMENT_REFUND_QUEUE } from '../src/notifications/payment-refund/payment-refund.queue';
import { REFUND_EMAIL_QUEUE } from '../src/notifications/refund-email/refund-email.queue';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createClient,
  createManager,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { settleQueues } from './support/queues';
import { resetRateLimit } from './support/rate-limit';
import { paymentIntentEvent, postStripeEvent } from './support/stripe-events';
import { fakeStripe } from './support/stripe-fake';

describe('Stock counts (e2e)', () => {
  const stripe = fakeStripe();
  const { refundPaymentIntent } = stripe;
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let managerToken: string;

  beforeAll(async () => {
    app = (await createTestApp({
      mail: { send: jest.fn() },
      stripe,
    })) as INestApplication<App>;
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    resetRateLimit(app);
    jest.clearAllMocks();
    managerToken = await login(await createManager(prisma));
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

  const count = (skuId: string, body: object) =>
    request(app.getHttpServer())
      .patch(`/v1/skus/${skuId}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send(body);

  const stockOf = async (skuId: string): Promise<number> =>
    (await prisma.productSku.findUniqueOrThrow({ where: { id: skuId } }))
      .stockQuantity;

  // A pending order of one line at 10.00 a unit, paid through the webhook.
  const sell = async (
    client: User,
    sku: ProductSku,
    quantity: number,
  ): Promise<string> => {
    const totalAmount = `${quantity * 10}.00`;
    const intentId = `pi_${sku.id}`;
    const order = await prisma.order.create({
      data: {
        clientId: client.id,
        paymentMethod: 'PAYMENT_INTENT',
        totalAmount,
        stripePaymentIntentId: intentId,
        items: {
          create: {
            skuId: sku.id,
            productId: sku.productId,
            productName: 'Classic Crew',
            skuCode: sku.skuCode,
            size: sku.size,
            color: sku.color,
            unitPrice: '10.00',
            quantity,
            lineTotal: totalAmount,
          },
        },
      },
    });
    await postStripeEvent(
      app,
      paymentIntentEvent(order.id, intentId, quantity * 1000),
    ).expect(204);

    return order.id;
  };

  const onSale = () =>
    createProductWithSku(prisma, {
      isActive: true,
      price: '10.00',
      stockQuantity: 10,
    });

  it('keeps a sale that a count made before it would erase', async () => {
    const { sku } = await onSale();
    await sell(await createClient(prisma), sku, 3);

    const refused = await count(sku.id, {
      stockQuantity: 10,
      expectedStockQuantity: 10,
      price: '12.00',
    }).expect(409);

    expect(refused.body).toMatchObject({
      type: 'urn:tshirt-store:problem:stock-changed',
      currentStockQuantity: 7,
    });
    const stored = await prisma.productSku.findUniqueOrThrow({
      where: { id: sku.id },
    });
    expect(stored.stockQuantity).toBe(7);
    expect(stored.price.toFixed(2)).toBe('10.00');

    const counted = await count(sku.id, {
      stockQuantity: 6,
      expectedStockQuantity: 7,
    }).expect(200);
    expect(counted.body).toMatchObject({ stockQuantity: 6 });
  });

  it('stores one of several counts sent at once', async () => {
    const { sku } = await onSale();
    const counts = [11, 12, 13, 14, 15];

    const responses = await Promise.all(
      counts.map((stockQuantity) =>
        count(sku.id, { stockQuantity, expectedStockQuantity: 10 }),
      ),
    );

    const stored = responses.filter(({ status }) => status === 200);
    const refused = responses.filter(({ status }) => status === 409);
    expect(stored).toHaveLength(1);
    expect(refused).toHaveLength(4);
    const { stockQuantity } = stored[0].body as { stockQuantity: number };
    await expect(stockOf(sku.id)).resolves.toBe(stockQuantity);
    for (const { body } of refused) {
      expect(body).toMatchObject({ currentStockQuantity: stockQuantity });
    }
  });

  it('adds up to the stock after it is created, sold, counted and returned', async () => {
    const { product } = await onSale();
    const client = await createClient(prisma);
    const clientToken = await login(client);
    refundPaymentIntent.mockResolvedValue({
      id: 're_counts',
      status: 'succeeded',
    });

    const created = await request(app.getHttpServer())
      .post('/v1/skus')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        productId: product.id,
        skuCode: 'COUNTED-L',
        size: 'L',
        color: 'Red',
        price: '10.00',
        stockQuantity: 10,
      })
      .expect(201);
    const sku = await prisma.productSku.findUniqueOrThrow({
      where: { id: (created.body as { id: string }).id },
    });
    const orderId = await sell(client, sku, 3);
    await count(sku.id, { stockQuantity: 9 }).expect(200);
    await count(sku.id, { stockQuantity: 9 }).expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ status: 'cancelled' })
      .expect(200);
    await settleQueues(app, PAYMENT_REFUND_QUEUE, REFUND_EMAIL_QUEUE);

    const movements = await prisma.stockMovement.findMany({
      where: { skuId: sku.id },
      orderBy: { createdAt: 'asc' },
    });
    const { id: managerId } = await prisma.user.findFirstOrThrow({
      where: { role: 'MANAGER' },
    });
    expect(
      movements.map(({ reason, quantity, stockAfter, ...by }) => [
        reason,
        quantity,
        stockAfter,
        by.orderId,
        by.changedBy,
      ]),
    ).toEqual([
      ['INITIAL', 10, 10, null, managerId],
      ['SALE', -3, 7, orderId, null],
      ['COUNT', 2, 9, null, managerId],
      ['CANCELLATION', 3, 12, orderId, null],
    ]);
    await expect(stockOf(sku.id)).resolves.toBe(12);
  });

  it('lists why the stock of a SKU changed, for managers only', async () => {
    const { sku } = await onSale();
    const other = await onSale();
    const client = await createClient(prisma);
    const history = (query = '?limit=20&offset=0', skuId = sku.id) =>
      request(app.getHttpServer()).get(
        `/v1/skus/${skuId}/stock-movements${query}`,
      );
    const asManager = (query?: string, skuId?: string) =>
      history(query, skuId).set('Authorization', `Bearer ${managerToken}`);
    const orderId = await sell(client, sku, 3);
    await count(sku.id, { stockQuantity: 20 }).expect(200);
    await count(other.sku.id, { stockQuantity: 1 }).expect(200);

    const all = await asManager().expect(200);
    expect(all.body).toMatchObject({
      items: [
        { reason: 'count', quantity: 13, stockAfter: 20, orderId: null },
        { reason: 'sale', quantity: -3, stockAfter: 7, orderId },
      ],
      pagination: { limit: 20, offset: 0, total: 2 },
    });
    const { items } = all.body as { items: { changedBy: string | null }[] };
    expect(items.map(({ changedBy }) => changedBy)).toEqual([
      expect.any(String),
      null,
    ]);

    const second = await asManager('?limit=1&offset=1').expect(200);
    expect(second.body).toMatchObject({
      items: [{ reason: 'sale' }],
      pagination: { limit: 1, offset: 1, total: 2 },
    });

    await history().expect(401);
    await history()
      .set('Authorization', `Bearer ${await login(client)}`)
      .expect(403);
    await asManager(undefined, randomUUID()).expect(404);
    await asManager('?limit=0&offset=0').expect(422);
    await asManager(undefined, 'not-a-uuid').expect(422);
  });

  it('refuses an expected stock that comes without a count', async () => {
    const { sku } = await onSale();

    await count(sku.id, { expectedStockQuantity: 10 }).expect(422);
    await count(sku.id, { price: '12.00', expectedStockQuantity: 10 }).expect(
      422,
    );
    await expect(stockOf(sku.id)).resolves.toBe(10);
  });
});
