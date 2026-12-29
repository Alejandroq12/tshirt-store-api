import type { INestApplication } from '@nestjs/common';
import { OrderStatus, type User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import { QUEUE_NAMES } from '../src/notifications/notifications.module';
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

const stripeIntent = (id: string, status = 'requires_payment_method') => ({
  id,
  status,
  client_secret: `${id}_secret_test`,
});

const amountTooSmall = () =>
  Object.assign(new Error('Amount must be at least $0.50 usd'), {
    type: 'StripeInvalidRequestError',
    code: 'amount_too_small',
  });

describe('Paying an order after losing the first answer (e2e)', () => {
  const stripe = fakeStripe();
  const { createPaymentIntent, retrievePaymentIntent } = stripe;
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
    jest.resetAllMocks();
    createPaymentIntent.mockResolvedValue(stripeIntent('pi_first'));
    retrievePaymentIntent.mockResolvedValue(stripeIntent('pi_first'));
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

  // Two units, so the payment is twice the price.
  const placeOrder = async (price = '19.99') => {
    const token = await login(await createClient(prisma));
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price,
      stockQuantity: 10,
    });
    await request(app.getHttpServer())
      .post('/v1/me/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(201);
    const response = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    return { token, sku, orderId: (response.body as { id: string }).id };
  };

  const pay = (token: string, orderId: string) =>
    request(app.getHttpServer())
      .post('/v1/payment-intents')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId });

  const orderRow = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id } });

  it('gives the same answer again, and that payment pays the order', async () => {
    const { token, orderId } = await placeOrder();

    const first = await pay(token, orderId).expect(201);
    await pay(token, orderId).expect(200, first.body as object);
    expect(createPaymentIntent).toHaveBeenCalledTimes(1);

    await postStripeEvent(
      app,
      paymentIntentEvent(orderId, 'pi_first', 3998),
    ).expect(204);
    await expect(orderRow(orderId)).resolves.toMatchObject({
      status: OrderStatus.PAID,
      stripePaymentIntentId: 'pi_first',
    });
  });

  it('opens one payment for requests sent at the same time', async () => {
    const { token, orderId } = await placeOrder();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => pay(token, orderId)),
    );

    expect(responses.map(({ status }) => status).sort()).toEqual([
      200, 200, 200, 200, 201,
    ]);
    expect(
      new Set(responses.map(({ body }) => (body as { id: string }).id)),
    ).toEqual(new Set(['pi_first']));
    await expect(orderRow(orderId)).resolves.toMatchObject({
      status: OrderStatus.PENDING,
      stripePaymentIntentId: 'pi_first',
    });
    expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('does not show the payment to another client', async () => {
    const { token, orderId } = await placeOrder();
    await pay(token, orderId).expect(201);
    const stranger = await login(await createClient(prisma));

    const response = await pay(stranger, orderId).expect(404);

    expect(JSON.stringify(response.body)).not.toContain('pi_first');
    expect(retrievePaymentIntent).not.toHaveBeenCalled();
  });

  it.each(['processing', 'succeeded'])(
    'says that the payment is in progress while Stripe reports %s',
    async (status) => {
      const { token, orderId } = await placeOrder();
      await pay(token, orderId).expect(201);
      retrievePaymentIntent.mockResolvedValue(stripeIntent('pi_first', status));

      const response = await pay(token, orderId).expect(409);

      expect(response.body).toEqual({
        type: 'urn:tshirt-store:problem:payment-in-progress',
        title: 'Payment already in progress',
        status: 409,
        instance: '/v1/payment-intents',
      });
      expect(createPaymentIntent).toHaveBeenCalledTimes(1);
    },
  );

  it('replaces a payment that Stripe cancelled, and the new one pays the order', async () => {
    const { token, orderId } = await placeOrder();
    await pay(token, orderId).expect(201);
    retrievePaymentIntent.mockResolvedValueOnce(
      stripeIntent('pi_first', 'canceled'),
    );
    createPaymentIntent.mockResolvedValue(stripeIntent('pi_second'));

    const response = await pay(token, orderId).expect(201);
    expect(response.body).toMatchObject({
      id: 'pi_second',
      clientSecret: 'pi_second_secret_test',
    });

    await postStripeEvent(
      app,
      paymentIntentEvent(orderId, 'pi_second', 3998),
    ).expect(204);
    await expect(orderRow(orderId)).resolves.toMatchObject({
      status: OrderStatus.PAID,
      stripePaymentIntentId: 'pi_second',
    });
  });

  it('answers 502 when Stripe does not return the payment, and works later', async () => {
    const { token, orderId } = await placeOrder();
    await pay(token, orderId).expect(201);
    retrievePaymentIntent.mockRejectedValueOnce(new Error('private detail'));

    await pay(token, orderId).expect(502);
    await pay(token, orderId).expect(200);
  });

  it('refuses an order whose total Stripe does not charge and keeps it pending', async () => {
    const { token, orderId } = await placeOrder('0.05');
    createPaymentIntent.mockRejectedValue(amountTooSmall());

    const response = await pay(token, orderId).expect(409);

    expect(response.body).toEqual({
      type: 'urn:tshirt-store:problem:amount-not-chargeable',
      title: 'Amount cannot be charged',
      status: 409,
      instance: '/v1/payment-intents',
    });
    await expect(orderRow(orderId)).resolves.toMatchObject({
      status: OrderStatus.PENDING,
      stripePaymentIntentId: null,
    });
  });

  it('refuses a Payment Link whose total Stripe does not charge', async () => {
    const token = await login(await createManager(prisma));
    const { sku } = await createProductWithSku(prisma, {
      isActive: true,
      price: '0.05',
    });
    stripe.createPaymentLink.mockRejectedValue(amountTooSmall());

    const response = await request(app.getHttpServer())
      .post('/v1/payment-links')
      .set('Authorization', `Bearer ${token}`)
      .send({ skuId: sku.id, quantity: 2 })
      .expect(409);

    expect(response.body).toEqual({
      type: 'urn:tshirt-store:problem:amount-not-chargeable',
      title: 'Amount cannot be charged',
      status: 409,
      instance: '/v1/payment-links',
    });
    await expect(prisma.paymentLink.count()).resolves.toBe(0);
  });
});
