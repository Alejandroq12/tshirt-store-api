import type { INestApplication } from '@nestjs/common';
import type { User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import { QUEUE_NAMES } from '../src/notifications/notifications.module';
import { PAYMENT_LINK_SYNC_QUEUE } from '../src/notifications/payment-link-sync/payment-link-sync.queue';
import { RECONCILIATION_QUEUE } from '../src/notifications/reconciliation/reconciliation.queue';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createManager,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { runScan, settleQueues } from './support/queues';
import { resetRateLimit } from './support/rate-limit';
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
});
