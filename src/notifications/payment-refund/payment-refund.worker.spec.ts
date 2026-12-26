import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import Stripe from 'stripe';

import type { StripeClient } from '../../payments/services/stripe.client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  CHECK_REFUND_JOB,
  type PaymentRefundJob,
  REFUND_PAYMENT_JOB,
} from './payment-refund.queue';
import type { RefundEmailProducer } from '../refund-email/refund-email.producer';
import type { ReviewAlertProducer } from '../review-alert/review-alert.producer';
import { PaymentRefundWorker } from './payment-refund.worker';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';

const job = (name = REFUND_PAYMENT_JOB) =>
  ({ name, data: { eventId: EVENT_ID } }) as Job<PaymentRefundJob>;

const storedEvent = ({
  refundPaymentIntentId = 'pi_1',
  refundedAt = null,
  reviewRequiredAt = null,
}: {
  refundPaymentIntentId?: string | null;
  refundedAt?: Date | null;
  reviewRequiredAt?: Date | null;
} = {}) => ({
  id: EVENT_ID,
  refundPaymentIntentId,
  refundedAt,
  reviewRequiredAt,
  errorMessage: 'Insufficient stock',
});

describe('PaymentRefundWorker', () => {
  const findUnique = jest.fn();
  const updateMany = jest.fn();
  const refundPaymentIntent = jest.fn();
  const prisma = {
    stripeWebhookEvent: { findUnique, updateMany },
  } as unknown as PrismaService;
  const retrieveRefund = jest.fn();
  const stripe = {
    refundPaymentIntent,
    retrieveRefund,
  } as unknown as StripeClient;
  const enqueueEmails = jest.fn();
  const emails = {
    enqueue: enqueueEmails,
  } as unknown as RefundEmailProducer;
  const enqueueAlerts = jest.fn();
  const alerts = {
    enqueue: enqueueAlerts,
  } as unknown as ReviewAlertProducer;
  const worker = new PaymentRefundWorker(prisma, stripe, emails, alerts);

  beforeEach(() => {
    jest.clearAllMocks();
    enqueueEmails.mockResolvedValue(undefined);
    enqueueAlerts.mockResolvedValue(undefined);
    findUnique.mockResolvedValue(storedEvent());
    updateMany.mockResolvedValue({ count: 1 });
    refundPaymentIntent.mockResolvedValue({ id: 're_1', status: 'succeeded' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refunds the recorded Payment Intent and then stores the refund', async () => {
    await worker.process(job());

    expect(refundPaymentIntent).toHaveBeenCalledTimes(1);
    expect(refundPaymentIntent).toHaveBeenCalledWith('pi_1');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: EVENT_ID, refundedAt: null },
      data: { stripeRefundId: 're_1', refundedAt: expect.any(Date) as Date },
    });
    expect(refundPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(
      updateMany.mock.invocationCallOrder[0],
    );
    expect(enqueueEmails.mock.calls).toEqual([[[EVENT_ID]]]);
    expect(updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueEmails.mock.invocationCallOrder[0],
    );
  });

  it('finishes the refund without an id when Stripe reports it already refunded', async () => {
    refundPaymentIntent.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'charge_already_refunded',
        message: 'Charge ch_1 has already been refunded.',
      }),
    );

    await expect(worker.process(job())).resolves.toBeUndefined();

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: EVENT_ID, refundedAt: null },
      data: { stripeRefundId: null, refundedAt: expect.any(Date) as Date },
    });
    expect(enqueueEmails).toHaveBeenCalledWith([EVENT_ID]);
  });

  it.each(['failed', 'canceled'])(
    'sends a refund Stripe returns as %s to review instead of finishing it',
    async (status) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      refundPaymentIntent.mockResolvedValue({ id: 're_1', status });

      await expect(worker.process(job())).resolves.toBeUndefined();

      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: EVENT_ID, refundedAt: null, reviewRequiredAt: null },
        data: {
          reviewRequiredAt: expect.any(Date) as Date,
          reviewAlertSettledAt: null,
          errorMessage: `Insufficient stock; Stripe refund re_1 ended as ${status}`,
        },
      });
      expect(error.mock.calls).toEqual([
        [{ eventId: EVENT_ID }, 'Payment refund needs review'],
      ]);
      expect(enqueueEmails).not.toHaveBeenCalled();
      expect(enqueueAlerts.mock.calls).toEqual([[[EVENT_ID]]]);
    },
  );

  it('sends a refund Stripe refuses to review with the code only, instead of retrying it', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    refundPaymentIntent.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'charge_disputed',
        message: 'Charge ch_1 has been charged back; cannot issue a refund.',
      }),
    );

    await expect(worker.process(job())).resolves.toBeUndefined();

    expect(updateMany.mock.calls).toEqual([
      [
        {
          where: { id: EVENT_ID, refundedAt: null, reviewRequiredAt: null },
          data: {
            reviewRequiredAt: expect.any(Date) as Date,
            reviewAlertSettledAt: null,
            errorMessage:
              'Insufficient stock; Stripe refused the refund: charge_disputed',
          },
        },
      ],
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(enqueueAlerts.mock.calls).toEqual([[[EVENT_ID]]]);
    expect(enqueueEmails).not.toHaveBeenCalled();
  });

  it('leaves the alert to whoever sent the refund to review first', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    refundPaymentIntent.mockResolvedValue({ id: 're_1', status: 'failed' });
    updateMany.mockResolvedValue({ count: 0 });

    await worker.process(job());

    expect(error).not.toHaveBeenCalled();
    expect(enqueueAlerts).not.toHaveBeenCalled();
  });

  it('finishes a refund Stripe reports as pending', async () => {
    refundPaymentIntent.mockResolvedValue({ id: 're_1', status: 'pending' });

    await worker.process(job());

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: EVENT_ID, refundedAt: null },
      data: { stripeRefundId: 're_1', refundedAt: expect.any(Date) as Date },
    });
  });

  it('leaves the refund unfinished and fails the job when Stripe fails', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const failure = new Stripe.errors.StripeAPIError({
      type: 'api_error',
      message: 'Stripe unavailable for pi_1',
    });
    refundPaymentIntent.mockRejectedValue(failure);

    await expect(worker.process(job())).rejects.toBe(failure);

    expect(updateMany).not.toHaveBeenCalled();
    expect(enqueueEmails).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.not.objectContaining({ message: expect.anything() as unknown }),
      'Stripe did not refund the payment',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('pi_1');
  });

  it.each([
    ['an event that no longer exists', null],
    ['an event with no refund', storedEvent({ refundPaymentIntentId: null })],
    ['a refund already finished', storedEvent({ refundedAt: new Date() })],
    ['a refund in review', storedEvent({ reviewRequiredAt: new Date() })],
  ])('calls Stripe for nothing on %s', async (_case, stored) => {
    findUnique.mockResolvedValue(stored);

    await worker.process(job());

    expect(refundPaymentIntent).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  describe('the check of a finished refund', () => {
    const finished = {
      id: EVENT_ID,
      stripeRefundId: 're_1' as string | null,
      reviewRequiredAt: null as Date | null,
      errorMessage: 'Insufficient stock',
    };

    beforeEach(() => {
      findUnique.mockResolvedValue(finished);
      retrieveRefund.mockResolvedValue({ id: 're_1', status: 'succeeded' });
    });

    it.each(['succeeded', 'pending'])(
      'stores the time when Stripe still reports it as %s',
      async (status) => {
        retrieveRefund.mockResolvedValue({ id: 're_1', status });

        await worker.process(job(CHECK_REFUND_JOB));

        expect(retrieveRefund.mock.calls).toEqual([['re_1']]);
        expect(updateMany.mock.calls).toEqual([
          [
            {
              where: { id: EVENT_ID },
              data: { refundCheckedAt: expect.any(Date) as Date },
            },
          ],
        ]);
        expect(refundPaymentIntent).not.toHaveBeenCalled();
        expect(enqueueAlerts).not.toHaveBeenCalled();
      },
    );

    it.each(['failed', 'canceled'])(
      'sends one Stripe now reports as %s to review, still marked as refunded',
      async (status) => {
        const error = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        retrieveRefund.mockResolvedValue({ id: 're_1', status });

        await worker.process(job(CHECK_REFUND_JOB));

        expect(updateMany.mock.calls).toEqual([
          [
            {
              where: {
                id: EVENT_ID,
                refundedAt: { not: null },
                reviewRequiredAt: null,
              },
              data: {
                reviewRequiredAt: expect.any(Date) as Date,
                reviewAlertSettledAt: null,
                errorMessage: `Insufficient stock; Stripe refund re_1 ended as ${status}`,
              },
            },
          ],
        ]);
        expect(error).toHaveBeenCalledTimes(1);
        expect(enqueueAlerts.mock.calls).toEqual([[[EVENT_ID]]]);
        expect(refundPaymentIntent).not.toHaveBeenCalled();
      },
    );

    it('sends one Stripe cannot find to review, still marked as refunded', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      retrieveRefund.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'resource_missing',
          message: "No such refund: 're_1'",
        }),
      );

      await expect(
        worker.process(job(CHECK_REFUND_JOB)),
      ).resolves.toBeUndefined();

      expect(updateMany.mock.calls).toEqual([
        [
          {
            where: {
              id: EVENT_ID,
              refundedAt: { not: null },
              reviewRequiredAt: null,
            },
            data: {
              reviewRequiredAt: expect.any(Date) as Date,
              reviewAlertSettledAt: null,
              errorMessage:
                'Insufficient stock; Stripe could not find refund re_1: resource_missing',
            },
          },
        ],
      ]);
      expect(enqueueAlerts.mock.calls).toEqual([[[EVENT_ID]]]);
    });

    it('stores nothing and fails the job when Stripe does not answer', async () => {
      const failure = new Error('Stripe unavailable');
      retrieveRefund.mockRejectedValue(failure);

      await expect(worker.process(job(CHECK_REFUND_JOB))).rejects.toBe(failure);

      expect(updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['an event that no longer exists', null],
      ['a refund with no Stripe id', { ...finished, stripeRefundId: null }],
      ['a refund in review', { ...finished, reviewRequiredAt: new Date() }],
    ])('asks Stripe nothing about %s', async (_case, stored) => {
      findUnique.mockResolvedValue(stored);

      await worker.process(job(CHECK_REFUND_JOB));

      expect(retrieveRefund).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });
  });

  it('rejects an unknown job name', async () => {
    await expect(worker.process(job('other'))).rejects.toThrow(
      'Unsupported payment refund job: other',
    );
    expect(findUnique).not.toHaveBeenCalled();
  });
});
