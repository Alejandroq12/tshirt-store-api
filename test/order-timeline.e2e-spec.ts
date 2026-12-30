import type { INestApplication } from '@nestjs/common';
import type { User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import type {
  OrderPageResponse,
  OrderResponse,
} from '../src/orders/types/orders.types';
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
import {
  paymentIntentEvent,
  postStripeEvent,
  repeatOf,
} from './support/stripe-events';
import { fakeStripe } from './support/stripe-fake';

describe('The history of an order (e2e)', () => {
  const stripe = fakeStripe();
  const { createPaymentIntent } = stripe;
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
    createPaymentIntent.mockResolvedValue({
      id: 'pi_timeline',
      client_secret: 'pi_timeline_secret_test',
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

  // Two units at 19.99, so the payment is 3998 cents. The intent is pi_timeline.
  const placeOrder = async () => {
    const token = await login(await createClient(prisma));
    const { sku } = await createProductWithSku(prisma, { isActive: true });
    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    const response = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const order = response.body as OrderResponse;
    await request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId: order.id })
      .expect(201);

    return { token, sku, order };
  };

  const moveTo = async (status: string, token: string, orderId: string) =>
    (
      await request(app.getHttpServer())
        .patch(`/v1/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status })
        .expect(200)
    ).body as OrderResponse;

  const readOrder = async (token: string, orderId: string) =>
    (
      await request(app.getHttpServer())
        .get(`/v1/orders/${orderId}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200)
    ).body as OrderResponse;

  const steps = ({ statusHistory }: OrderResponse) =>
    statusHistory.map(({ status, by }) => [status, by]);

  it('follows an order from the cart to the shipment, each step once', async () => {
    const { token, order } = await placeOrder();
    const managerToken = await login(await createManager(prisma));
    expect(order.statusHistory).toEqual([
      { status: 'pending', at: order.createdAt, by: 'client' },
    ]);

    const event = paymentIntentEvent(order.id, 'pi_timeline', 3998);
    await postStripeEvent(app, event).expect(204);
    await postStripeEvent(app, event).expect(204);
    await postStripeEvent(app, repeatOf(event)).expect(204);
    const paid = await readOrder(token, order.id);
    expect(steps(paid)).toEqual([
      ['pending', 'client'],
      ['paid', 'system'],
    ]);
    expect(paid.statusHistory[1].at).toBe(paid.paidAt);

    await moveTo('processing', managerToken, order.id);
    const shipped = await moveTo('shipped', managerToken, order.id);
    expect(steps(shipped)).toEqual([
      ['pending', 'client'],
      ['paid', 'system'],
      ['processing', 'manager'],
      ['shipped', 'manager'],
    ]);

    await expect(readOrder(token, order.id)).resolves.toEqual(shipped);
    const mine = await request(app.getHttpServer())
      .get('/v1/me/orders?limit=10&offset=0')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((mine.body as OrderPageResponse).items).toEqual([shipped]);
  });
});
