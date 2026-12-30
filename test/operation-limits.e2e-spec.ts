import type { INestApplication } from '@nestjs/common';
import type { User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createClient,
  createManager,
  createProductWithSku,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { resetRateLimit } from './support/rate-limit';
import { fakeStripe } from './support/stripe-fake';

describe('The limits of the costly operations (e2e)', () => {
  const stripe = fakeStripe();
  let app: INestApplication<App>;
  let prisma: PrismaService;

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
    const intent = { id: 'pi_limits', client_secret: 'pi_limits_secret_test' };
    stripe.createPaymentIntent.mockReset().mockResolvedValue(intent);
    stripe.retrievePaymentIntent
      .mockReset()
      .mockResolvedValue({ ...intent, status: 'requires_payment_method' });
    stripe.createPaymentLink.mockReset().mockResolvedValue({
      id: 'plink_limits',
      url: 'https://buy.stripe.com/test_limits',
    });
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

  const placeOrder = async (skuId: string) => {
    const token = await login(await createClient(prisma));
    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId, quantity: 1 })
      .expect(201);
    const order = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    return { token, orderId: (order.body as { id: string }).id };
  };

  const pay = ({ token, orderId }: { token: string; orderId: string }) =>
    request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId });

  const stripeRequests = () =>
    stripe.createPaymentIntent.mock.calls.length +
    stripe.retrievePaymentIntent.mock.calls.length;

  it('stops one client asking Stripe for a payment again and again', async () => {
    const { sku } = await createProductWithSku(prisma, { isActive: true });
    const insistent = await placeOrder(sku.id);
    const other = await placeOrder(sku.id);

    await pay(insistent).expect(201);
    for (let attempt = 2; attempt <= 30; attempt += 1) {
      await pay(insistent).expect(200);
    }
    const reached = stripeRequests();
    expect(reached).toBeGreaterThanOrEqual(30);

    const refused = await pay(insistent).expect(429);
    expect(refused.headers['retry-after']).toMatch(/^\d+$/);
    expect(refused.body).toMatchObject({
      detail: 'Too many payment requests. Try again later.',
    });
    expect(stripeRequests()).toBe(reached);

    // Same address, another client.
    stripe.createPaymentIntent.mockResolvedValue({
      id: 'pi_other',
      client_secret: 'pi_other_secret_test',
    });
    await pay(other).expect(201);
  });

  it('stops one manager creating Payment Links without end', async () => {
    const { sku } = await createProductWithSku(prisma, { isActive: true });
    const token = await login(await createManager(prisma));
    const createLink = () =>
      request(app.getHttpServer())
        .post('/v1/payment-links')
        .set('Authorization', `Bearer ${token}`)
        .send({ skuId: sku.id, quantity: 1 });

    for (let link = 1; link <= 30; link += 1) {
      stripe.createPaymentLink.mockResolvedValueOnce({
        id: `plink_limits_${link}`,
        url: `https://buy.stripe.com/test_limits_${link}`,
      });
      await createLink().expect(201);
    }
    await createLink().expect(429);

    expect(stripe.createPaymentLink).toHaveBeenCalledTimes(30);
  });

  it('stops one manager uploading without end, before the file is read', async () => {
    const { product } = await createProductWithSku(prisma);
    const upload = (token: string) =>
      request(app.getHttpServer())
        .post(`/v1/products/${product.id}/images`)
        .set('Authorization', `Bearer ${token}`);
    const token = await login(await createManager(prisma));

    // An upload without a file counts too.
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      await upload(token).field('primary', 'true').expect(422);
    }

    // Reading this file would answer 415.
    const text = Buffer.from('not an image');
    const file = { filename: 'notes.txt', contentType: 'text/plain' };
    const refused = await upload(token).attach('file', text, file).expect(429);
    expect(refused.body).toMatchObject({
      detail: 'Too many image uploads. Try again later.',
    });
    await expect(prisma.productImage.count()).resolves.toBe(0);

    const colleague = await login(await createManager(prisma));
    await upload(colleague).attach('file', text, file).expect(415);
  });
});
