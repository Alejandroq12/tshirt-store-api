import { readFileSync } from 'node:fs';

import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient, type StockMovementReason } from '@prisma/client';

import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createClient,
  createManager,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';

describe('Database (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    await truncateAll(prisma);
  });

  afterAll(async () => {
    await truncateAll(prisma);
    await app.close();
  });

  describe('isolation', () => {
    it('starts every test from an empty database', async () => {
      await createClient(prisma);
      expect(await prisma.user.count()).toBe(1);

      await truncateAll(prisma);

      expect(await prisma.user.count()).toBe(0);
      expect(await prisma.product.count()).toBe(0);
    });

    it('clears products, which no DELETE could do', async () => {
      await createProductWithSku(prisma);

      await truncateAll(prisma);

      expect(await prisma.product.count()).toBe(0);
    });
  });

  it('gives every query of the API 10 s', async () => {
    await expect(prisma.$queryRaw`SHOW statement_timeout`).resolves.toEqual([
      { statement_timeout: '10s' },
    ]);
  });

  describe('the guard on truncation', () => {
    it('refuses a database that is not the end-to-end one', async () => {
      const elsewhere = new URL(process.env.DATABASE_URL!);
      elsewhere.pathname = '/postgres';

      const wrongDatabase = new PrismaClient({
        datasourceUrl: elsewhere.toString(),
      });

      try {
        await expect(truncateAll(wrongDatabase)).rejects.toThrow(
          /Refusing to truncate "postgres"/,
        );
      } finally {
        await wrongDatabase.$disconnect();
      }
    });
  });

  describe('fixtures', () => {
    it('creates a user whose password is known to the test', async () => {
      const user = await createClient(prisma);

      expect(user.role).toBe('CLIENT');
      expect(user.passwordHash).not.toBe(KNOWN_PASSWORD);
      expect(user.email).toBe(user.email.toLowerCase());
    });

    it('creates a product with one SKU and a known stock count', async () => {
      const { product, sku } = await createProductWithSku(prisma, {
        stockQuantity: 4,
      });

      expect(sku.productId).toBe(product.id);
      expect(sku.stockQuantity).toBe(4);
      expect(product.isActive).toBe(false);
    });

    it('keeps money as a decimal, never as a float', async () => {
      const { sku } = await createProductWithSku(prisma, { price: '19.99' });

      expect(sku.price).toBeInstanceOf(Prisma.Decimal);
      expect(sku.price.toString()).toBe('19.99');
    });
  });

  it('fills the history of old orders only with what they keep', async () => {
    const client = await createClient(prisma);
    const manager = await createManager(prisma);
    const { sku } = await createProductWithSku(prisma);
    const link = await prisma.paymentLink.create({
      data: {
        skuId: sku.id,
        quantity: 1,
        stripePaymentLinkId: 'plink_old',
        url: 'https://buy.stripe.com/test_old',
        createdBy: manager.id,
      },
    });
    const createdAt = new Date('2026-09-01T10:00:00.000Z');
    const paidAt = new Date('2026-09-01T10:05:00.000Z');
    const cancelledAt = new Date('2026-09-01T10:10:00.000Z');
    const store = async (
      name: string,
      order: object,
      refundReason?: string,
    ) => {
      const { id } = await prisma.order.create({
        data: {
          clientId: client.id,
          paymentMethod: 'PAYMENT_INTENT',
          totalAmount: '19.99',
          stripePaymentIntentId: `pi_${name}`,
          createdAt,
          ...order,
        },
      });
      if (refundReason) {
        await prisma.stripeWebhookEvent.create({
          data: {
            stripeEventId: `evt_${name}`,
            eventType: 'payment_intent.succeeded',
            payload: {},
            orderId: id,
            processedAt: cancelledAt,
            refundPaymentIntentId: `pi_${name}`,
            errorMessage: refundReason,
          },
        });
      }
      return id;
    };
    const cancelled = { status: 'CANCELLED', cancelledAt };
    const ids = {
      pending: await store('pending', {}),
      shipped: await store('shipped', { status: 'SHIPPED', paidAt }),
      bySystem: await store(
        'system',
        cancelled,
        'Insufficient stock; the order was cancelled and the payment is refunded; refunded',
      ),
      beforePayment: await store(
        'before',
        cancelled,
        'Payment Intent order was already cancelled; the payment is refunded',
      ),
      afterPayment: await store(
        'after',
        { ...cancelled, paidAt },
        'The client cancelled the paid order; the payment is refunded',
      ),
      byLink: await store('link', {
        status: 'PAID',
        paymentMethod: 'PAYMENT_LINK',
        paymentLinkId: link.id,
        stripePaymentIntentId: null,
        stripeCheckoutSessionId: 'cs_old',
        paidAt,
      }),
    };

    await prisma.$executeRawUnsafe(
      readFileSync(
        'prisma/migrations/20261229040000_order_status_changes_backfill/migration.sql',
        'utf8',
      ),
    );

    const history = async (orderId: string) =>
      (
        await prisma.orderStatusChange.findMany({
          where: { orderId },
          orderBy: { status: 'asc' },
        })
      ).map(({ status, changedBy, changedAt }) => [
        status,
        changedBy,
        changedAt,
      ]);
    const pending = ['PENDING', client.id, createdAt];
    const paid = ['PAID', null, paidAt];
    await expect(history(ids.pending)).resolves.toEqual([pending]);
    await expect(history(ids.shipped)).resolves.toEqual([pending, paid]);
    await expect(history(ids.bySystem)).resolves.toEqual([
      pending,
      ['CANCELLED', null, cancelledAt],
    ]);
    await expect(history(ids.beforePayment)).resolves.toEqual([
      pending,
      ['CANCELLED', client.id, cancelledAt],
    ]);
    await expect(history(ids.afterPayment)).resolves.toEqual([
      pending,
      paid,
      ['CANCELLED', client.id, cancelledAt],
    ]);
    await expect(history(ids.byLink)).resolves.toEqual([paid]);
  });

  describe('constraints the application relies on instead of re-checking', () => {
    it('rejects a physical delete of a product', async () => {
      const { product } = await createProductWithSku(prisma);

      await expect(
        prisma.product.delete({ where: { id: product.id } }),
      ).rejects.toThrow(/cannot be physically deleted/i);

      expect(await prisma.product.count()).toBe(1);
    });

    it('rejects negative stock', async () => {
      const { sku } = await createProductWithSku(prisma, { stockQuantity: 1 });

      await expect(
        prisma.productSku.update({
          where: { id: sku.id },
          data: { stockQuantity: { decrement: 5 } },
        }),
      ).rejects.toThrow(/chk_skus_stock/);
    });

    it('rejects a duplicate SKU code across the whole store', async () => {
      const { sku } = await createProductWithSku(prisma);
      const { product } = await createProductWithSku(prisma);

      await expect(
        prisma.productSku.create({
          data: {
            productId: product.id,
            skuCode: sku.skuCode,
            size: 'L',
            color: 'red',
            price: '24.99',
            stockQuantity: 1,
          },
        }),
      ).rejects.toThrow(/uq_skus_code|Unique constraint/i);
    });

    it('rejects an email that is not lowercase', async () => {
      await expect(
        createClient(prisma).then(
          () =>
            prisma.$executeRaw`
            INSERT INTO users (email, password_hash, first_name, last_name)
            VALUES ('MixedCase@example.com', 'x', 'Ana', 'Rivera')
          `,
        ),
      ).rejects.toThrow(/chk_users_email_lower/);
    });

    it('allows only one pending order per client', async () => {
      const client = await createClient(prisma);

      const pending = {
        clientId: client.id,
        status: 'PENDING' as const,
        paymentMethod: 'PAYMENT_INTENT' as const,
        totalAmount: '19.99',
      };

      await prisma.order.create({ data: pending });

      await expect(prisma.order.create({ data: pending })).rejects.toThrow(
        /uq_one_pending_order|Unique constraint/i,
      );
    });

    it('allows only one recorded refund per Payment Intent', async () => {
      const refunded = (stripeEventId: string, intentId: string | null) => ({
        stripeEventId,
        eventType: 'payment_intent.succeeded',
        payload: {},
        processedAt: new Date(),
        refundPaymentIntentId: intentId,
      });

      await prisma.stripeWebhookEvent.createMany({
        data: [
          refunded('evt_first', 'pi_twice'),
          refunded('evt_other', 'pi_other'),
          refunded('evt_none_1', null),
          refunded('evt_none_2', null),
        ],
      });

      await expect(
        prisma.stripeWebhookEvent.create({
          data: refunded('evt_second', 'pi_twice'),
        }),
      ).rejects.toThrow(/uq_webhook_refund_intent|Unique constraint/i);
    });

    it('names the order of a sale or a cancellation, and of nothing else', async () => {
      const { sku } = await createProductWithSku(prisma);
      const client = await createClient(prisma);
      const order = await prisma.order.create({
        data: {
          clientId: client.id,
          paymentMethod: 'PAYMENT_INTENT',
          totalAmount: '19.99',
        },
      });
      const store = (reason: StockMovementReason, orderId?: string) =>
        prisma.stockMovement.create({
          data: { skuId: sku.id, reason, quantity: -1, stockAfter: 9, orderId },
        });

      for (const reason of ['SALE', 'CANCELLATION'] as const) {
        await expect(store(reason)).rejects.toThrow(/chk_stock_movement/);
        await store(reason, order.id);
      }
      for (const reason of ['INITIAL', 'COUNT'] as const) {
        await expect(store(reason, order.id)).rejects.toThrow(
          /chk_stock_movement/,
        );
        await store(reason);
      }
      await expect(store('SALE', order.id)).rejects.toThrow(
        /uq_stock_movement_order|Unique constraint/i,
      );
    });

    it('stores each status of an order once', async () => {
      const client = await createClient(prisma);
      const order = await prisma.order.create({
        data: {
          clientId: client.id,
          paymentMethod: 'PAYMENT_INTENT',
          totalAmount: '19.99',
        },
      });
      const pending = {
        orderId: order.id,
        status: 'PENDING' as const,
        changedBy: client.id,
        changedAt: order.createdAt,
      };

      await prisma.orderStatusChange.create({ data: pending });

      await expect(
        prisma.orderStatusChange.create({ data: pending }),
      ).rejects.toThrow(/order_status_changes_pkey|Unique constraint/i);
    });

    it('keeps when, who and the note of a settled review together, and only in review', async () => {
      const manager = await createManager(prisma);
      const settlement = {
        reviewSettledAt: new Date(),
        reviewSettledBy: manager.id,
        reviewNote: 'Refunded by hand',
      };
      const store = (stripeEventId: string, review: object) =>
        prisma.stripeWebhookEvent.create({
          data: {
            stripeEventId,
            eventType: 'payment_intent.succeeded',
            payload: {},
            ...review,
          },
        });

      await store('evt_settled', {
        reviewRequiredAt: new Date(),
        ...settlement,
      });

      await expect(store('evt_not_in_review', settlement)).rejects.toThrow(
        /chk_webhook_review/,
      );
      for (const missing of Object.keys(settlement)) {
        await expect(
          store(`evt_without_${missing}`, {
            reviewRequiredAt: new Date(),
            ...settlement,
            [missing]: null,
          }),
        ).rejects.toThrow(/chk_webhook_review/);
      }
    });
  });
});
