import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';

import type { PaymentLinkAvailabilityService } from '../../payments/services/payment-link-availability.service';
import type { StripeWebhookService } from '../../payments/services/stripe-webhook.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ReconciliationProducer } from './reconciliation.producer';
import {
  PROCESS_STRIPE_EVENT_JOB,
  SCAN_PENDING_JOB,
  type StripeReconciliationJob,
} from './reconciliation.queue';
import type { StockNotificationProducer } from '../delivery/stock-notification.producer';
import type { CancellationAlertProducer } from '../cancellation-alert/cancellation-alert.producer';
import type { PaymentLinkSyncProducer } from '../payment-link-sync/payment-link-sync.producer';
import type { PaymentRefundProducer } from '../payment-refund/payment-refund.producer';
import type { RefundEmailProducer } from '../refund-email/refund-email.producer';
import type { ReviewAlertProducer } from '../review-alert/review-alert.producer';
import { ReconciliationWorker, SCAN_PAGE_SIZE } from './reconciliation.worker';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const NOTIFICATION_ID = '22222222-2222-4222-8222-222222222222';
const LINK_ID = '33333333-3333-4333-8333-333333333333';

const pageOf = (size: number, offset = 0) =>
  Array.from({ length: size }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(offset + index).padStart(12, '0')}`,
  }));
const sqlText = (query: Prisma.Sql) => query.strings.join(' ');

describe('ReconciliationWorker', () => {
  const queryRaw = jest.fn();
  const processWebhook = jest.fn();
  const enqueueStripeEvents = jest.fn();
  const enqueueNotifications = jest.fn();
  const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
  const webhooks = {
    process: processWebhook,
  } as unknown as StripeWebhookService;
  const reconciliation = {
    enqueueStripeEvents,
  } as unknown as ReconciliationProducer;
  const notifications = {
    enqueue: enqueueNotifications,
  } as unknown as StockNotificationProducer;
  const outOfSyncPage = jest.fn();
  const enqueueLinks = jest.fn();
  const linkAvailability = {
    outOfSyncPage,
  } as unknown as PaymentLinkAvailabilityService;
  const linkSync = {
    enqueue: enqueueLinks,
  } as unknown as PaymentLinkSyncProducer;
  const enqueueRefunds = jest.fn();
  const enqueueRefundChecks = jest.fn();
  const refunds = {
    enqueue: enqueueRefunds,
    enqueueChecks: enqueueRefundChecks,
  } as unknown as PaymentRefundProducer;
  const enqueueRefundEmails = jest.fn();
  const refundEmails = {
    enqueue: enqueueRefundEmails,
  } as unknown as RefundEmailProducer;
  const enqueueReviewAlerts = jest.fn();
  const reviewAlerts = {
    enqueue: enqueueReviewAlerts,
  } as unknown as ReviewAlertProducer;
  const enqueueCancellationAlerts = jest.fn();
  const cancellationAlerts = {
    enqueue: enqueueCancellationAlerts,
  } as unknown as CancellationAlertProducer;
  const worker = new ReconciliationWorker(
    prisma,
    webhooks,
    reconciliation,
    notifications,
    linkAvailability,
    linkSync,
    refunds,
    refundEmails,
    reviewAlerts,
    cancellationAlerts,
  );
  const scan = () =>
    worker.process({
      name: SCAN_PENDING_JOB,
      data: {},
    } as Job<StripeReconciliationJob>);

  beforeEach(() => {
    jest.clearAllMocks();
    processWebhook.mockResolvedValue(undefined);
    enqueueStripeEvents.mockResolvedValue(undefined);
    enqueueNotifications.mockResolvedValue(undefined);
    outOfSyncPage.mockResolvedValue([]);
    enqueueLinks.mockResolvedValue(undefined);
    enqueueRefunds.mockResolvedValue(undefined);
    enqueueRefundChecks.mockResolvedValue(undefined);
    enqueueRefundEmails.mockResolvedValue(undefined);
    enqueueReviewAlerts.mockResolvedValue(undefined);
    enqueueCancellationAlerts.mockResolvedValue(undefined);
    queryRaw.mockResolvedValue([]);
  });

  it('scans and enqueues only pending rows while claiming them with SKIP LOCKED', async () => {
    queryRaw
      .mockResolvedValueOnce([{ id: EVENT_ID }])
      .mockResolvedValueOnce([{ id: NOTIFICATION_ID }]);

    await scan();

    const [events, stock, refundRows] = queryRaw.mock.calls.map(
      ([query]: [Prisma.Sql]) => sqlText(query),
    );
    expect(queryRaw).toHaveBeenCalledTimes(7);
    expect(events).toContain('FROM stripe_webhook_events');
    expect(events).toContain('processed_at IS NULL');
    expect(events).toContain('AND review_required_at IS NULL');
    expect(events).toContain('ORDER BY created_at, id');
    expect(events).toContain('FOR UPDATE SKIP LOCKED');
    expect(events).not.toContain('(created_at, id) >');
    expect(stock).toContain('FROM stock_notifications');
    expect(stock).toContain('sent_at IS NULL');
    expect(stock).toContain('AND dropped_at IS NULL');
    expect(stock).toContain('ORDER BY id');
    expect(stock).toContain('FOR UPDATE SKIP LOCKED');
    expect(stock).not.toContain('AND id >');
    expect(refundRows).toContain('FROM stripe_webhook_events');
    expect(refundRows).toContain('refund_payment_intent_id IS NOT NULL');
    expect(refundRows).toContain('refunded_at IS NULL');
    expect(refundRows).toContain('AND review_required_at IS NULL');
    expect(refundRows).toContain('FOR UPDATE SKIP LOCKED');
    expect(enqueueStripeEvents).toHaveBeenCalledWith([EVENT_ID]);
    expect(enqueueNotifications).toHaveBeenCalledWith([NOTIFICATION_ID]);
    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('enqueues one refund job per refund that has not finished, paging by keyset', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    const secondPage = pageOf(1, SCAN_PAGE_SIZE);
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);

    await scan();

    expect(queryRaw).toHaveBeenCalledTimes(8);
    const [second] = queryRaw.mock.calls[3] as [Prisma.Sql];
    expect(sqlText(second)).toContain('refunded_at IS NULL');
    expect(sqlText(second)).toContain('AND (created_at, id) > (');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueRefunds.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [secondPage.map(({ id }) => id)],
    ]);
  });

  it('enqueues the refund emails that are not settled, paging by keyset', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    const secondPage = pageOf(1, SCAN_PAGE_SIZE);
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);

    await scan();

    const [first] = queryRaw.mock.calls[3] as [Prisma.Sql];
    const [second] = queryRaw.mock.calls[4] as [Prisma.Sql];
    expect(sqlText(first)).toContain('refunded_at IS NOT NULL');
    expect(sqlText(first)).toContain('AND refund_email_settled_at IS NULL');
    expect(sqlText(first)).toContain('AND review_required_at IS NULL');
    expect(sqlText(first)).toContain('FOR UPDATE SKIP LOCKED');
    expect(sqlText(second)).toContain('AND (created_at, id) > (');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueRefundEmails.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [secondPage.map(({ id }) => id)],
    ]);
    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('enqueues the review alerts that are not settled, paging by keyset', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    const secondPage = pageOf(1, SCAN_PAGE_SIZE);
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);

    await scan();

    const [first] = queryRaw.mock.calls[4] as [Prisma.Sql];
    const [second] = queryRaw.mock.calls[5] as [Prisma.Sql];
    expect(sqlText(first)).toContain('review_required_at IS NOT NULL');
    expect(sqlText(first)).toContain('AND review_alert_settled_at IS NULL');
    expect(sqlText(first)).toContain('AND review_settled_at IS NULL');
    expect(sqlText(first)).toContain('FOR UPDATE SKIP LOCKED');
    expect(sqlText(second)).toContain('AND (created_at, id) > (');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueReviewAlerts.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [secondPage.map(({ id }) => id)],
    ]);
  });

  it('enqueues a check of the refunds that are due one, paging by keyset', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    const secondPage = pageOf(1, SCAN_PAGE_SIZE);
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);

    await scan();

    const [first] = queryRaw.mock.calls[5] as [Prisma.Sql];
    const [second] = queryRaw.mock.calls[6] as [Prisma.Sql];
    expect(sqlText(first)).toContain('stripe_refund_id IS NOT NULL');
    expect(sqlText(first)).toContain('AND review_required_at IS NULL');
    expect(sqlText(first)).toContain('FOR UPDATE SKIP LOCKED');
    expect(sqlText(second)).toContain('AND (created_at, id) > (');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueRefundChecks.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [secondPage.map(({ id }) => id)],
    ]);
    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('enqueues the shipment alerts still due, paging by id', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    const secondPage = pageOf(1, SCAN_PAGE_SIZE);
    for (let query = 0; query < 6; query += 1) {
      queryRaw.mockResolvedValueOnce([]);
    }
    queryRaw.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(secondPage);

    await scan();

    const [first] = queryRaw.mock.calls[6] as [Prisma.Sql];
    const [second] = queryRaw.mock.calls[7] as [Prisma.Sql];
    expect(sqlText(first)).toContain('FROM orders');
    expect(sqlText(first)).toContain('cancellation_alert_due_at IS NOT NULL');
    expect(sqlText(first)).toContain('FOR UPDATE SKIP LOCKED');
    expect(sqlText(second)).toContain('AND id >');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueCancellationAlerts.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [secondPage.map(({ id }) => id)],
    ]);
  });

  it('pages past a full page of Stripe events by keyset until a short page', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    const secondPage = pageOf(1, SCAN_PAGE_SIZE);
    queryRaw
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage)
      .mockResolvedValueOnce([]);

    await scan();

    expect(queryRaw).toHaveBeenCalledTimes(8);
    const [first] = queryRaw.mock.calls[0] as [Prisma.Sql];
    const [second] = queryRaw.mock.calls[1] as [Prisma.Sql];
    expect(first.values).toEqual([SCAN_PAGE_SIZE]);
    expect(sqlText(second)).toContain('AND (created_at, id) > (');
    expect(sqlText(second)).toContain('FROM stripe_webhook_events');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueStripeEvents.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [secondPage.map(({ id }) => id)],
    ]);
    expect(enqueueNotifications).toHaveBeenCalledWith([]);
  });

  it('pages past a full page of stock notifications by id until a short page', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([]);

    await scan();

    expect(queryRaw).toHaveBeenCalledTimes(8);
    const [second] = queryRaw.mock.calls[2] as [Prisma.Sql];
    expect(sqlText(second)).toContain('FROM stock_notifications');
    expect(sqlText(second)).toContain('AND id >');
    expect(second.values).toEqual([firstPage.at(-1)!.id, SCAN_PAGE_SIZE]);
    expect(enqueueNotifications.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [[]],
    ]);
  });

  it('enqueues one sync job per Payment Link whose Stripe state is wrong', async () => {
    queryRaw.mockResolvedValue([]);
    outOfSyncPage.mockResolvedValueOnce([{ id: LINK_ID }]);

    await scan();

    expect(outOfSyncPage).toHaveBeenCalledTimes(1);
    expect(outOfSyncPage).toHaveBeenCalledWith(null, SCAN_PAGE_SIZE);
    expect(enqueueLinks).toHaveBeenCalledWith([LINK_ID]);
  });

  it('pages past a full page of out-of-sync Payment Links', async () => {
    const firstPage = pageOf(SCAN_PAGE_SIZE);
    queryRaw.mockResolvedValue([]);
    outOfSyncPage.mockResolvedValueOnce(firstPage).mockResolvedValueOnce([]);

    await scan();

    expect(outOfSyncPage.mock.calls).toEqual([
      [null, SCAN_PAGE_SIZE],
      [firstPage.at(-1)!.id, SCAN_PAGE_SIZE],
    ]);
    expect(enqueueLinks.mock.calls).toEqual([
      [firstPage.map(({ id }) => id)],
      [[]],
    ]);
  });

  it('logs a scan that found pending rows and stays quiet for an idle one', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    queryRaw
      .mockResolvedValueOnce([{ id: EVENT_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await scan();
    await scan();

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      {
        pendingStripeEvents: 1,
        pendingStockNotifications: 0,
        outOfSyncPaymentLinks: 0,
        unfinishedRefunds: 0,
        unsentRefundEmails: 0,
        unsentReviewAlerts: 0,
        refundsToCheck: 0,
        unsentCancellationAlerts: 0,
      },
      'reconciliation scan completed',
    );
    log.mockRestore();
  });

  it('reprocesses one durable Stripe event through the idempotent handler', async () => {
    await worker.process({
      name: PROCESS_STRIPE_EVENT_JOB,
      data: { eventId: EVENT_ID },
    } as Job<StripeReconciliationJob>);

    expect(processWebhook).toHaveBeenCalledWith(EVENT_ID);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('propagates processing failure so BullMQ applies retry and backoff', async () => {
    const failure = new Error('stock still unavailable');
    processWebhook.mockRejectedValue(failure);

    await expect(
      worker.process({
        name: PROCESS_STRIPE_EVENT_JOB,
        data: { eventId: EVENT_ID },
      } as Job<StripeReconciliationJob>),
    ).rejects.toBe(failure);
  });

  it('rejects jobs outside the reconciliation protocol', async () => {
    await expect(
      worker.process({
        name: 'unknown',
        data: {},
      } as Job<StripeReconciliationJob>),
    ).rejects.toThrow('Unsupported reconciliation job: unknown');
  });

  it('logs a failed job through the logger', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    worker.onFailed(
      {
        id: `stripe-${EVENT_ID}`,
        name: PROCESS_STRIPE_EVENT_JOB,
        attemptsMade: 2,
      } as Job<StripeReconciliationJob>,
      new Error('Checkout Session is missing payment data'),
    );

    expect(warn).toHaveBeenCalledWith(
      {
        jobId: `stripe-${EVENT_ID}`,
        job: PROCESS_STRIPE_EVENT_JOB,
        attemptsMade: 2,
        error: 'Error',
      },
      'reconciliation job failed',
    );
    warn.mockRestore();
  });
});
