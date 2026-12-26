import { randomUUID } from 'node:crypto';

import { INestApplication } from '@nestjs/common';
import {
  OrderStatus,
  PaymentMethod,
  PrismaClient,
  type User,
} from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import Stripe from 'stripe';

import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import { createClient, createProductWithSku } from './support/fixtures';

// A payment's database work must not grow with its order lines: locks, totals,
// the stock change and the cart clean-up each run once for the whole order.
// No product here crosses the low-stock threshold, so the cycle adds nothing.
describe('Query count of a paid order (e2e)', () => {
  const signer = new Stripe('sk_test_signature_only');
  const prisma = new PrismaClient({
    datasourceUrl: process.env.DATABASE_URL,
    errorFormat: 'minimal',
    log: [{ emit: 'event', level: 'query' }],
  });
  let counting = false;
  let queries = 0;
  let marker = '';
  let markerSeen = (): void => undefined;
  let app: INestApplication<App>;

  beforeAll(async () => {
    prisma.$on('query', ({ query }) => {
      if (query === marker) markerSeen();
      else if (counting) queries += 1;
    });
    app = (await createTestApp({
      prisma,
      stripe: {
        constructEvent: (payload: Buffer, signature: string, secret: string) =>
          signer.webhooks.constructEvent(payload, signature, secret),
        createPaymentIntent: jest.fn(),
        createPaymentLink: jest.fn(),
        cancelPaymentIntent: jest.fn(),
        setPaymentLinkActive: jest.fn(),
        refundPaymentIntent: jest.fn(),
        retrieveRefund: jest.fn(),
        isPaymentRefunded: jest.fn(),
      },
    })) as INestApplication<App>;
  });

  beforeEach(async () => {
    await truncateAll(prisma);
  });

  afterAll(async () => {
    await truncateAll(prisma);
    await app.close();
    await prisma.$disconnect();
  });

  // Prisma can deliver a query event after the call that ran it has returned,
  // so the COMMIT of the seed was sometimes counted as part of the payment.
  // Events keep their order: once the marker's arrives, every earlier one has.
  const settleQueryEvents = (): Promise<void> =>
    new Promise((resolve, reject) => {
      marker = `SELECT 1 /* ${randomUUID()} */`;
      markerSeen = resolve;
      prisma.$queryRawUnsafe(marker).catch(reject);
    });

  // Each line is its own product with 100 units at 1.00. Half the cart rows
  // hold more than was paid and are reduced; the rest are used up.
  const seedPendingOrder = async (client: User, lines: number) => {
    const skus = [];
    for (let line = 0; line < lines; line += 1) {
      const { sku } = await createProductWithSku(prisma, {
        isActive: true,
        price: '1.00',
        stockQuantity: 100,
      });
      skus.push(sku);
    }
    const intentId = `pi_${randomUUID()}`;
    const order = await prisma.order.create({
      data: {
        clientId: client.id,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        totalAmount: `${lines}.00`,
        stripePaymentIntentId: intentId,
        items: {
          create: skus.map((sku) => ({
            skuId: sku.id,
            productId: sku.productId,
            productName: 'Classic Crew',
            skuCode: sku.skuCode,
            size: sku.size,
            color: sku.color,
            unitPrice: '1.00',
            quantity: 1,
            lineTotal: '1.00',
          })),
        },
      },
    });
    await prisma.cart.create({
      data: {
        clientId: client.id,
        items: {
          create: skus.map((sku, index) => ({
            skuId: sku.id,
            quantity: index % 2 === 0 ? 2 : 1,
          })),
        },
      },
    });

    return { orderId: order.id, intentId, skus };
  };

  const countPayment = async (lines: number): Promise<number> => {
    await truncateAll(prisma);
    const client = await createClient(prisma);
    const { orderId, intentId, skus } = await seedPendingOrder(client, lines);
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: intentId,
          status: 'succeeded',
          amount_received: lines * 100,
          currency: 'usd',
          metadata: { orderId },
        },
      },
    });

    await settleQueryEvents();
    queries = 0;
    counting = true;
    await request(app.getHttpServer())
      .post('/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set(
        'Stripe-Signature',
        signer.webhooks.generateTestHeaderString({
          payload,
          secret: process.env.STRIPE_WEBHOOK_SECRET!,
        }),
      )
      .send(payload)
      .expect(204);
    await settleQueryEvents();
    counting = false;
    const counted = queries;

    await expect(
      prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    ).resolves.toMatchObject({ status: OrderStatus.PAID });
    await expect(
      prisma.productSku.count({
        where: { id: { in: skus.map(({ id }) => id) }, stockQuantity: 99 },
      }),
    ).resolves.toBe(lines);
    await expect(
      prisma.cartItem.count({ where: { cart: { clientId: client.id } } }),
    ).resolves.toBe(Math.ceil(lines / 2));

    return counted;
  };

  it('runs as many queries for a 50-line payment as for a 10-line one', async () => {
    const ten = await countPayment(10);
    const fifty = await countPayment(50);

    expect(fifty).toBe(ten);
  });
});
