import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { User } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';

import { ReconciliationProducer } from '../src/notifications/reconciliation/reconciliation.producer';
import { RECONCILIATION_QUEUE } from '../src/notifications/reconciliation/reconciliation.queue';
import { ReviewAlertProducer } from '../src/notifications/review-alert/review-alert.producer';
import { REVIEW_ALERT_QUEUE } from '../src/notifications/review-alert/review-alert.queue';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';
import {
  createClient,
  createManager,
  KNOWN_PASSWORD,
} from './support/fixtures';
import { runScan, settleQueues } from './support/queues';
import { resetRateLimit } from './support/rate-limit';
import {
  checkoutSessionEvent,
  constructEvent,
  paymentIntentEvent,
} from './support/stripe-events';

interface ReviewBody {
  id: string;
  status: string;
}

interface ReviewPageBody {
  items: ReviewBody[];
  pagination: { limit: number; offset: number; total: number };
}

const MINUTE_MS = 60_000;

describe('Payments in review (e2e)', () => {
  const createPaymentLink = jest.fn();
  const createPaymentIntent = jest.fn();
  const cancelPaymentIntent = jest.fn();
  const setPaymentLinkActive = jest.fn();
  const refundPaymentIntent = jest.fn();
  const retrieveRefund = jest.fn();
  const isPaymentRefunded = jest.fn();
  const sendMail = jest.fn();
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = (await createTestApp({
      mail: { send: sendMail },
      stripe: {
        createPaymentLink,
        createPaymentIntent,
        cancelPaymentIntent,
        setPaymentLinkActive,
        refundPaymentIntent,
        retrieveRefund,
        isPaymentRefunded,
        constructEvent,
      },
    })) as INestApplication<App>;
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    resetRateLimit(app);
    jest.resetAllMocks();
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

    return (response.body as { accessToken: string }).accessToken;
  };

  const loginManager = async () => login(await createManager(prisma));

  // An event as the webhook leaves it when it sends the payment to review.
  const storeReview = (state: object = {}) => {
    const event = checkoutSessionEvent('buyer@example.com', 'pi_review');
    return prisma.stripeWebhookEvent.create({
      data: {
        stripeEventId: event.id,
        eventType: event.type,
        payload: event,
        errorMessage: 'Checkout Session cannot be matched locally',
        reviewRequiredAt: new Date(),
        ...state,
      },
    });
  };

  const settledBy = (manager: User) => ({
    reviewSettledAt: new Date(),
    reviewSettledBy: manager.id,
    reviewNote: 'Refunded by hand',
  });

  const listReviews = (token: string, query: object = {}) =>
    request(app.getHttpServer())
      .get('/v1/payment-reviews')
      .set('Authorization', `Bearer ${token}`)
      .query({ limit: 20, offset: 0, ...query });

  const getReview = (token: string, id: string) =>
    request(app.getHttpServer())
      .get(`/v1/payment-reviews/${id}`)
      .set('Authorization', `Bearer ${token}`);

  const settleReview = (token: string, id: string, note: string) =>
    request(app.getHttpServer())
      .patch(`/v1/payment-reviews/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ note });

  const pageOf = async (token: string, query?: object) => {
    const response = await listReviews(token, query).expect(200);
    const { items, pagination } = response.body as ReviewPageBody;

    return { ids: items.map(({ id }) => id), pagination };
  };

  it('lists the newest review first, in pages, without the other events', async () => {
    const token = await loginManager();
    const openedAgo = (minutes: number) => ({
      reviewRequiredAt: new Date(Date.now() - minutes * MINUTE_MS),
    });
    // Stored in another order than they were opened.
    const middle = await storeReview(openedAgo(2));
    const newest = await storeReview(openedAgo(1));
    const oldest = await storeReview(openedAgo(3));
    await storeReview({ reviewRequiredAt: null });

    await expect(pageOf(token)).resolves.toEqual({
      ids: [newest.id, middle.id, oldest.id],
      pagination: { limit: 20, offset: 0, total: 3 },
    });
    await expect(pageOf(token, { limit: 2, offset: 1 })).resolves.toEqual({
      ids: [middle.id, oldest.id],
      pagination: { limit: 2, offset: 1, total: 3 },
    });
    await expect(pageOf(token, { limit: 500, offset: 3 })).resolves.toEqual({
      ids: [],
      pagination: { limit: 100, offset: 3, total: 3 },
    });
  });

  it('filters the reviews by status', async () => {
    const manager = await createManager(prisma);
    const token = await login(manager);
    const open = await storeReview();
    const settled = await storeReview(settledBy(manager));

    await expect(pageOf(token, { status: 'open' })).resolves.toMatchObject({
      ids: [open.id],
      pagination: { total: 1 },
    });
    await expect(pageOf(token, { status: 'settled' })).resolves.toMatchObject({
      ids: [settled.id],
      pagination: { total: 1 },
    });
    await expect(pageOf(token)).resolves.toMatchObject({
      pagination: { total: 2 },
    });
  });

  it('reads one review from the stored event', async () => {
    const token = await loginManager();
    const sale = await storeReview();
    const orderId = randomUUID();
    const cartPayment = await storeReview({
      payload: paymentIntentEvent(orderId, 'pi_cart', 3997),
      errorMessage: 'Payment Intent amount is not the order total',
    });

    const saleResponse = await getReview(token, sale.id).expect(200);
    expect(saleResponse.body).toEqual({
      id: sale.id,
      status: 'open',
      reason: 'Checkout Session cannot be matched locally',
      stripeEventId: sale.stripeEventId,
      stripePaymentIntentId: 'pi_review',
      orderId: null,
      buyerEmail: 'buyer@example.com',
      amount: '50.00',
      openedAt: sale.reviewRequiredAt!.toISOString(),
      settledAt: null,
      note: null,
    });
    const cartResponse = await getReview(token, cartPayment.id).expect(200);
    expect(cartResponse.body).toMatchObject({
      stripePaymentIntentId: 'pi_cart',
      orderId,
      buyerEmail: null,
      amount: '39.97',
    });
  });

  it('answers 404 for an event that is not in review and 422 for a bad request', async () => {
    const token = await loginManager();
    const pending = await storeReview({ reviewRequiredAt: null });

    await getReview(token, pending.id).expect(404);
    await getReview(token, randomUUID()).expect(404);
    await getReview(token, 'not-a-uuid').expect(422);
    await listReviews(token, { status: 'closed' }).expect(422);
    await listReviews(token, { limit: 0 }).expect(422);
    await listReviews(token, { sort: 'asc' }).expect(422);
  });

  it('settles a review once, with the manager and the note', async () => {
    const manager = await createManager(prisma);
    const token = await login(manager);
    const { id } = await storeReview();

    const settled = await settleReview(token, id, 'Refunded by hand').expect(
      200,
    );
    await settleReview(token, id, 'Something else').expect(409);

    expect(settled.body).toMatchObject({
      id,
      status: 'settled',
      settledAt: expect.any(String) as string,
      note: 'Refunded by hand',
    });
    const read = await getReview(token, id).expect(200);
    expect(read.body).toEqual(settled.body);
    await expect(
      prisma.stripeWebhookEvent.findUniqueOrThrow({ where: { id } }),
    ).resolves.toMatchObject({
      reviewSettledBy: manager.id,
      reviewNote: 'Refunded by hand',
      processedAt: null,
    });
  });

  it('settles nothing without a valid note or outside a review', async () => {
    const token = await loginManager();
    const open = await storeReview();
    const pending = await storeReview({ reviewRequiredAt: null });

    await settleReview(token, open.id, '').expect(422);
    await settleReview(token, open.id, 'x'.repeat(501)).expect(422);
    await settleReview(token, 'not-a-uuid', 'Done').expect(422);
    await settleReview(token, pending.id, 'Done').expect(404);

    await expect(
      prisma.stripeWebhookEvent.count({
        where: { reviewSettledAt: { not: null } },
      }),
    ).resolves.toBe(0);
  });

  it('keeps one note when five managers settle a review at the same time', async () => {
    const managers = await Promise.all(
      Array.from({ length: 5 }, () => createManager(prisma)),
    );
    const tokens = await Promise.all(managers.map(login));
    const { id } = await storeReview();

    const responses = await Promise.all(
      tokens.map((token, index) => settleReview(token, id, `Note ${index}`)),
    );

    expect(responses.map(({ status }) => status).sort()).toEqual([
      200, 409, 409, 409, 409,
    ]);
    const winner = responses.findIndex(({ status }) => status === 200);
    await expect(
      prisma.stripeWebhookEvent.findUniqueOrThrow({ where: { id } }),
    ).resolves.toMatchObject({
      reviewSettledBy: managers[winner].id,
      reviewNote: `Note ${winner}`,
    });
  });

  it('leaves a settled review out of the scan, even if its alert never went out', async () => {
    const token = await loginManager();
    const { id } = await storeReview();
    await settleReview(token, id, 'Refunded by hand').expect(200);
    const alerts = jest.spyOn(app.get(ReviewAlertProducer), 'enqueue');
    const payments = jest.spyOn(
      app.get(ReconciliationProducer),
      'enqueueStripeEvents',
    );

    await runScan(app);
    await settleQueues(app, RECONCILIATION_QUEUE, REVIEW_ALERT_QUEUE);

    // The scan ran: it asked for both, with no event to send.
    expect(alerts.mock.calls).toEqual([[[]]]);
    expect(payments.mock.calls).toEqual([[[]]]);
    expect(sendMail).not.toHaveBeenCalled();
    alerts.mockRestore();
    payments.mockRestore();
  });

  it('answers 401 without a session and 403 to a client', async () => {
    const { id } = await storeReview();
    const clientToken = await login(await createClient(prisma));

    for (const [method, path] of [
      ['get', '/v1/payment-reviews?limit=20&offset=0'],
      ['get', `/v1/payment-reviews/${id}`],
    ] as const) {
      await request(app.getHttpServer())[method](path).expect(401);
      await request(app.getHttpServer())
        [method](path)
        .set('Authorization', `Bearer ${clientToken}`)
        .expect(403);
    }
  });
});
