import type { INestApplication } from '@nestjs/common';
import { OrderStatus, type User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import { QUEUE_NAMES } from '../src/notifications/notifications.module';
import { PAYMENT_LINK_SYNC_QUEUE } from '../src/notifications/payment-link-sync/payment-link-sync.queue';
import { RECONCILIATION_QUEUE } from '../src/notifications/reconciliation/reconciliation.queue';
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
import { checkoutSessionEvent, postStripeEvent } from './support/stripe-events';
import { fakeStripe } from './support/stripe-fake';

interface LinkBody {
  id: string;
  url: string;
}

describe('Payment Links (e2e)', () => {
  const stripe = fakeStripe();
  const { createPaymentLink, setPaymentLinkActive } = stripe;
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
    jest.resetAllMocks();
    // The id that checkoutSessionEvent pays through.
    createPaymentLink.mockResolvedValue({
      id: 'plink_checkout',
      url: 'https://buy.stripe.com/test_checkout',
    });
    setPaymentLinkActive.mockResolvedValue({ id: 'plink_checkout' });
    managerToken = await login(await createManager(prisma));
  });

  // A job still running would deadlock with the truncate of the next test.
  afterEach(() => settleQueues(app, ...QUEUE_NAMES));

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

  const createLink = async (skuId: string, quantity = 2) => {
    const response = await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ skuId, quantity })
      .expect(201);

    return response.body as LinkBody;
  };

  // Five units at 25.00, sold two at a time.
  const linkedSku = async () => {
    const { product, sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '25.00',
      stockQuantity: 5,
    });

    return { product, sku, link: await createLink(sku.id) };
  };

  const updateSku = (skuId: string, change: object) =>
    request(app.getHttpServer())
      .patch(`/v1/skus/${skuId}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send(change);

  const scan = async () => {
    await runScan(app);
    await settleQueues(app, RECONCILIATION_QUEUE, PAYMENT_LINK_SYNC_QUEUE);
  };

  const linkRow = (id: string) =>
    prisma.paymentLink.findUniqueOrThrow({ where: { id } });

  it('returns the price and the state of a new link', async () => {
    const { link } = await linkedSku();

    expect(link).toMatchObject({
      unitPrice: '25.00',
      currency: 'USD',
      active: true,
      disabledAt: null,
    });
  });

  it('stops selling at an old price and sells again if the price returns', async () => {
    const { sku, link } = await linkedSku();

    await updateSku(sku.id, { price: '40.00' }).expect(200);
    await scan();
    expect(setPaymentLinkActive.mock.calls).toEqual([
      ['plink_checkout', false],
    ]);
    await expect(linkRow(link.id)).resolves.toMatchObject({
      stripeActive: false,
    });

    await updateSku(sku.id, { price: '25.00' }).expect(200);
    await scan();
    expect(setPaymentLinkActive.mock.calls).toEqual([
      ['plink_checkout', false],
      ['plink_checkout', true],
    ]);
    await expect(linkRow(link.id)).resolves.toMatchObject({
      stripeActive: true,
    });
  });

  it('keeps a link off while a manager has it switched off', async () => {
    const { link } = await linkedSku();
    await prisma.paymentLink.update({
      where: { id: link.id },
      data: { disabledAt: new Date() },
    });

    await scan();
    await scan();

    expect(setPaymentLinkActive.mock.calls).toEqual([
      ['plink_checkout', false],
    ]);
  });

  it('leaves a link made before prices were stored selling', async () => {
    const { sku, link } = await linkedSku();
    await prisma.paymentLink.update({
      where: { id: link.id },
      data: { unitPrice: null },
    });

    await updateSku(sku.id, { price: '40.00' }).expect(200);
    await scan();

    expect(setPaymentLinkActive).not.toHaveBeenCalled();
  });

  it('serves a buyer who paid the price they saw, after it changed', async () => {
    const buyer = await createClient(prisma);
    const { sku } = await linkedSku();
    await updateSku(sku.id, { price: '40.00' }).expect(200);

    await postStripeEvent(
      app,
      checkoutSessionEvent(buyer.email, 'pi_link'),
    ).expect(204);

    const order = await prisma.order.findFirstOrThrow({
      include: { items: true },
    });
    expect(order).toMatchObject({
      clientId: buyer.id,
      status: OrderStatus.PAID,
    });
    expect(order.totalAmount.toFixed(2)).toBe('50.00');
    expect(order.items[0].unitPrice.toFixed(2)).toBe('25.00');
  });

  it('sends a sale at another total to review without touching the stock', async () => {
    const buyer = await createClient(prisma);
    const { sku } = await linkedSku();
    const event = checkoutSessionEvent(buyer.email, 'pi_link');
    event.data.object.amount_total = 4000;

    await postStripeEvent(app, event).expect(204);

    const stored = await prisma.stripeWebhookEvent.findUniqueOrThrow({
      where: { stripeEventId: event.id },
    });
    expect(stored).toMatchObject({
      processedAt: null,
      errorMessage:
        'Checkout Session total is not the total of the Payment Link',
    });
    expect(stored.reviewRequiredAt).toBeInstanceOf(Date);
    await expect(prisma.order.count()).resolves.toBe(0);
    await expect(
      prisma.productSku.findUniqueOrThrow({ where: { id: sku.id } }),
    ).resolves.toMatchObject({ stockQuantity: 5 });
    expect(stripe.refundPaymentIntent).not.toHaveBeenCalled();
  });
});
