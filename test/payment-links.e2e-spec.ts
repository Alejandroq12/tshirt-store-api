import { randomUUID } from 'node:crypto';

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

  const updateLink = (id: string, body: object, token = managerToken) =>
    request(app.getHttpServer())
      .patch(`/v1/payment-links/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const listLinks = (query = '?limit=20&offset=0', token = managerToken) =>
    request(app.getHttpServer())
      .get(`/v1/payment-links${query}`)
      .set('Authorization', `Bearer ${token}`);

  it('lists the links, newest first, a page at a time', async () => {
    const { sku, link: first } = await linkedSku();
    createPaymentLink.mockResolvedValue({
      id: 'plink_second',
      url: 'https://buy.stripe.com/test_second',
    });
    const second = await createLink(sku.id, 1);

    const all = await listLinks().expect(200);
    expect(all.body).toEqual({
      items: [second, first],
      pagination: { limit: 20, offset: 0, total: 2 },
    });

    const page = await listLinks('?limit=1&offset=1').expect(200);
    expect(page.body).toEqual({
      items: [first],
      pagination: { limit: 1, offset: 1, total: 2 },
    });
  });

  it('switches a link off once, keeps it off, and switches it on again', async () => {
    const { link } = await linkedSku();

    const off = await updateLink(link.id, { disabled: true }).expect(200);
    const { disabledAt } = off.body as { disabledAt: string };
    expect(disabledAt).toEqual(expect.any(String));
    await settleQueues(app, PAYMENT_LINK_SYNC_QUEUE);
    await expect(linkRow(link.id)).resolves.toMatchObject({
      stripeActive: false,
    });

    const again = await updateLink(link.id, { disabled: true }).expect(200);
    expect(again.body).toMatchObject({ disabledAt, active: false });
    await scan();

    const on = await updateLink(link.id, { disabled: false }).expect(200);
    expect(on.body).toMatchObject({ disabledAt: null });
    await settleQueues(app, PAYMENT_LINK_SYNC_QUEUE);
    await expect(linkRow(link.id)).resolves.toMatchObject({
      stripeActive: true,
    });
    expect(setPaymentLinkActive.mock.calls).toEqual([
      ['plink_checkout', false],
      ['plink_checkout', true],
    ]);
  });

  it('keeps an old price off even when a manager switches the link on', async () => {
    const { sku, link } = await linkedSku();
    await updateLink(link.id, { disabled: true }).expect(200);
    await updateSku(sku.id, { price: '40.00' }).expect(200);

    await updateLink(link.id, { disabled: false }).expect(200);
    await scan();

    await expect(linkRow(link.id)).resolves.toMatchObject({
      stripeActive: false,
      disabledAt: null,
    });
  });

  it('refuses a client, an unknown link and an invalid request', async () => {
    const { link } = await linkedSku();
    const clientToken = await login(await createClient(prisma));

    await listLinks(undefined, clientToken).expect(403);
    await updateLink(link.id, { disabled: true }, clientToken).expect(403);
    await updateLink(randomUUID(), { disabled: true }).expect(404);
    await updateLink('not-a-uuid', { disabled: true }).expect(422);
    await updateLink(link.id, {}).expect(422);
    await updateLink(link.id, { disabled: true, url: 'x' }).expect(422);
    await listLinks('?limit=0&offset=0').expect(422);
    await request(app.getHttpServer()).get('/v1/payment-links').expect(401);
    await request(app.getHttpServer())
      .patch(`/v1/payment-links/${link.id}`)
      .send({ disabled: true })
      .expect(401);
    await expect(linkRow(link.id)).resolves.toMatchObject({
      disabledAt: null,
    });
  });

  it.each([
    ['price', '/v1/skus/', 'sku', { price: '40.00' }],
    ['stock', '/v1/skus/', 'sku', { stockQuantity: 1 }],
    ['status', '/v1/products/', 'product', { status: 'inactive' }],
  ] as const)(
    'stops selling after a change of %s without waiting for the scan',
    async (_name, path, changed, change) => {
      const created = await linkedSku();

      await request(app.getHttpServer())
        .patch(`${path}${created[changed].id}`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send(change)
        .expect(200);
      await settleQueues(app, PAYMENT_LINK_SYNC_QUEUE);

      expect(setPaymentLinkActive.mock.calls).toEqual([
        ['plink_checkout', false],
      ]);
      await expect(linkRow(created.link.id)).resolves.toMatchObject({
        stripeActive: false,
      });
    },
  );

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
