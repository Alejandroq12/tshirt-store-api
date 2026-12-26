import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import type { EnvironmentVariables } from '../../config/env.validation';
import type { PrismaService } from '../../prisma/prisma.service';
import { PaymentReviewStatus } from '../payment-reviews.dto';
import {
  PAYMENT_REVIEW_SELECT,
  type StoredReview,
} from './payment-review-response';
import { PaymentReviewsService } from './payment-reviews.service';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';

const MANAGER: SessionPrincipal = {
  id: '22222222-2222-4222-8222-222222222222',
  role: 'MANAGER',
  sessionId: '33333333-3333-4333-8333-333333333333',
};

const storedReview: StoredReview = {
  id: REVIEW_ID,
  stripeEventId: 'evt_1',
  orderId: null,
  payload: {
    type: 'payment_intent.succeeded',
    data: {
      object: { id: 'pi_1', amount_received: 3998, currency: 'usd' },
    },
  },
  errorMessage: 'Payment Intent amount is not the order total',
  reviewRequiredAt: new Date('2026-08-26T15:00:00.000Z'),
  reviewSettledAt: null,
  reviewNote: null,
};

describe('PaymentReviewsService', () => {
  const findMany = jest.fn();
  const count = jest.fn();
  const findUnique = jest.fn();
  const updateMany = jest.fn();
  const prisma = {
    stripeWebhookEvent: { findMany, count, findUnique, updateMany },
    $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
  } as unknown as PrismaService;
  const service = new PaymentReviewsService(prisma, {
    get: () => 'USD',
  } as unknown as ConfigService<EnvironmentVariables, true>);

  beforeEach(() => {
    jest.resetAllMocks();
    findMany.mockResolvedValue([storedReview]);
    count.mockResolvedValue(1);
    findUnique.mockResolvedValue(storedReview);
    updateMany.mockResolvedValue({ count: 1 });
  });

  describe('list', () => {
    it('returns a page of the payments in review, newest first', async () => {
      const page = await service.list({ limit: 20, offset: 40 });

      const where = { reviewRequiredAt: { not: null } };
      expect(findMany).toHaveBeenCalledWith({
        where,
        orderBy: [{ reviewRequiredAt: 'desc' }, { id: 'desc' }],
        skip: 40,
        take: 20,
        select: PAYMENT_REVIEW_SELECT,
      });
      expect(count).toHaveBeenCalledWith({ where });
      expect(page).toEqual({
        items: [
          expect.objectContaining({
            id: REVIEW_ID,
            status: 'open',
            amount: '39.98',
          }),
        ],
        pagination: { limit: 20, offset: 40, total: 1 },
      });
    });

    it.each([
      [PaymentReviewStatus.OPEN, null],
      [PaymentReviewStatus.SETTLED, { not: null }],
    ])('returns only the %s reviews', async (status, reviewSettledAt) => {
      await service.list({ limit: 20, offset: 0, status });

      const where = { reviewRequiredAt: { not: null }, reviewSettledAt };
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(count).toHaveBeenCalledWith({ where });
    });

    it('shortens a page to 100 reviews', async () => {
      const page = await service.list({ limit: 500, offset: 0 });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 100 }),
      );
      expect(page.pagination.limit).toBe(100);
    });
  });

  describe('get', () => {
    it('returns the review with that id', async () => {
      await expect(service.get(REVIEW_ID)).resolves.toMatchObject({
        id: REVIEW_ID,
        stripeEventId: 'evt_1',
        openedAt: '2026-08-26T15:00:00.000Z',
      });

      expect(findUnique).toHaveBeenCalledWith({
        where: { id: REVIEW_ID },
        select: PAYMENT_REVIEW_SELECT,
      });
    });

    it.each([
      ['an event that does not exist', null],
      [
        'an event that is not in review',
        { ...storedReview, reviewRequiredAt: null },
      ],
    ])('answers 404 for %s', async (_case, stored) => {
      findUnique.mockResolvedValue(stored);

      await expect(service.get(REVIEW_ID)).rejects.toThrow(NotFoundException);
    });
  });

  describe('settle', () => {
    const settledReview = {
      ...storedReview,
      reviewSettledAt: new Date('2026-08-26T16:30:00.000Z'),
      reviewNote: 'Refunded by hand',
    };
    const settle = () =>
      service.settle(REVIEW_ID, { note: 'Refunded by hand' }, MANAGER);

    it('stores when, who and the note on an open review', async () => {
      findUnique.mockResolvedValue(settledReview);

      await expect(settle()).resolves.toMatchObject({
        status: 'settled',
        settledAt: '2026-08-26T16:30:00.000Z',
        note: 'Refunded by hand',
      });

      expect(updateMany.mock.calls).toEqual([
        [
          {
            where: {
              id: REVIEW_ID,
              reviewRequiredAt: { not: null },
              reviewSettledAt: null,
            },
            data: {
              reviewSettledAt: expect.any(Date) as Date,
              reviewSettledBy: MANAGER.id,
              reviewNote: 'Refunded by hand',
            },
          },
        ],
      ]);
    });

    it.each([
      ['409 for a review already settled', settledReview, ConflictException],
      ['404 for a review that does not exist', null, NotFoundException],
    ])('answers %s', async (_case, stored, exception) => {
      updateMany.mockResolvedValue({ count: 0 });
      findUnique.mockResolvedValue(stored);

      await expect(settle()).rejects.toThrow(exception);
    });
  });
});
