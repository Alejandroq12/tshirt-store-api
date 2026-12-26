import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { OrderRefundService } from './order-refund.service';

const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const REASON = 'The client cancelled the order';

const session = (paymentIntent: string | null) => ({
  id: EVENT_ID,
  payload: {
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_1', payment_intent: paymentIntent } },
  },
});

describe('OrderRefundService', () => {
  const findFirst = jest.fn();
  const update = jest.fn();
  const transaction = {
    stripeWebhookEvent: { findFirst, update },
  } as unknown as Prisma.TransactionClient;
  const service = new OrderRefundService();
  let logged: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    update.mockResolvedValue({ id: EVENT_ID });
    logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    [
      'the Payment Intent event',
      {
        id: EVENT_ID,
        payload: {
          type: 'payment_intent.succeeded',
          data: { object: { id: 'pi_1' } },
        },
      },
    ],
    ['the Checkout Session event', session('pi_1')],
  ])('records the refund on %s that paid the order', async (_case, stored) => {
    findFirst.mockResolvedValue(stored);

    await expect(service.record(transaction, ORDER_ID, REASON)).resolves.toBe(
      EVENT_ID,
    );

    expect(findFirst).toHaveBeenCalledWith({
      where: { orderId: ORDER_ID, processedAt: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, payload: true },
    });
    expect(update.mock.calls).toEqual([
      [
        {
          where: { id: EVENT_ID },
          data: { refundPaymentIntentId: 'pi_1', errorMessage: REASON },
        },
      ],
    ]);
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([
    ['no event paid the order', null],
    ['its Checkout Session names no intent', session(null)],
  ])('records nothing and says so when %s', async (_case, stored) => {
    findFirst.mockResolvedValue(stored);

    await expect(
      service.record(transaction, ORDER_ID, REASON),
    ).resolves.toBeNull();

    expect(update).not.toHaveBeenCalled();
    expect(logged.mock.calls).toEqual([
      [
        { orderId: ORDER_ID },
        'cancelled order has no stored payment to refund',
      ],
    ]);
  });
});
