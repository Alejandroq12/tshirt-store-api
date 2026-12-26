import { Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Job } from 'bullmq';

import type { MailService } from '../../mail/mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { ManagerMailService } from '../manager-mail/manager-mail.service';
import {
  type ReviewAlertJob,
  SEND_REVIEW_ALERT_JOB,
} from './review-alert.queue';
import { ReviewAlertWorker } from './review-alert.worker';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';

const job = (name = SEND_REVIEW_ALERT_JOB) =>
  ({
    id: `review-alert-${EVENT_ID}`,
    name,
    attemptsMade: 1,
    data: { eventId: EVENT_ID },
  }) as Job<ReviewAlertJob>;

const inReview = {
  id: EVENT_ID,
  stripeEventId: 'evt_1',
  orderId: null as string | null,
  payload: {
    type: 'payment_intent.succeeded',
    data: { object: { metadata: { orderId: ORDER_ID } } },
  } as object,
  errorMessage: 'Payment Intent amount does not match the order',
  reviewRequiredAt: new Date(),
  reviewAlertSettledAt: null as Date | null,
  reviewSettledAt: null as Date | null,
};

const smtpRefusal = (command: string) =>
  Object.assign(new Error('550 <mia@example.com> rejected'), {
    code: 'EENVELOPE',
    command,
    responseCode: 550,
  });

describe('ReviewAlertWorker', () => {
  const findUnique = jest.fn();
  const updateMany = jest.fn();
  const findManagers = jest.fn();
  const send = jest.fn();
  const prisma = {
    stripeWebhookEvent: { findUnique, updateMany },
    user: { findMany: findManagers },
  } as unknown as PrismaService;
  const worker = new ReviewAlertWorker(
    prisma,
    new ManagerMailService(prisma, { send } as unknown as MailService),
  );
  let logged: jest.SpyInstance;

  const expectSettled = () => {
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: EVENT_ID, reviewAlertSettledAt: null },
      data: { reviewAlertSettledAt: expect.any(Date) as Date },
    });
  };

  const sentText = () => (send.mock.calls[0] as [{ text: string }])[0].text;

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue(inReview);
    updateMany.mockResolvedValue({ count: 1 });
    findManagers.mockResolvedValue([
      { email: 'leo@example.com' },
      { email: 'mia@example.com' },
    ]);
    send.mockResolvedValue(undefined);
    logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends one email to every manager and settles the alert after it', async () => {
    await worker.process(job());

    expect(findManagers).toHaveBeenCalledWith({
      where: { role: UserRole.MANAGER },
      select: { email: true },
      orderBy: { email: 'asc' },
    });
    expect(send.mock.calls).toEqual([
      [
        {
          to: 'leo@example.com, mia@example.com',
          subject: 'A payment needs review',
          text: [
            'A payment could not be settled and is waiting for a person.',
            '',
            'Reason: Payment Intent amount does not match the order',
            'Stripe event: evt_1',
            `Order: ${ORDER_ID}`,
            `Stored event: ${EVENT_ID}`,
            '',
            `Settle it or try it again at /v1/payment-reviews/${EVENT_ID}`,
          ].join('\n'),
        },
      ],
    ]);
    expectSettled();
    expect(send.mock.invocationCallOrder[0]).toBeLessThan(
      updateMany.mock.invocationCallOrder[0],
    );
    expect(logged).not.toHaveBeenCalled();
  });

  it('names the order the event is linked to', async () => {
    findUnique.mockResolvedValue({
      ...inReview,
      orderId: ORDER_ID,
      payload: {},
    });

    await worker.process(job());

    expect(sentText()).toContain(`Order: ${ORDER_ID}\n`);
  });

  it.each([
    ['a Payment Link sale', { data: { object: { id: 'cs_1' } } }],
    [
      'an order id another integration wrote',
      { data: { object: { metadata: { orderId: 'A-1001' } } } },
    ],
    ['an event stored without its data', {}],
  ])('says there is no order for %s', async (_case, payload) => {
    findUnique.mockResolvedValue({ ...inReview, payload });

    await worker.process(job());

    expect(sentText()).toContain('Order: none\n');
  });

  it.each([
    ['an event that no longer exists', null],
    ['an event a person handed back', { ...inReview, reviewRequiredAt: null }],
    [
      'an alert already settled',
      { ...inReview, reviewAlertSettledAt: new Date() },
    ],
    [
      'a review a manager already settled',
      { ...inReview, reviewSettledAt: new Date() },
    ],
  ])('sends nothing for %s', async (_case, stored) => {
    findUnique.mockResolvedValue(stored);

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('settles the alert with an error line when every manager is refused', async () => {
    send.mockRejectedValue(smtpRefusal('RCPT TO'));

    await expect(worker.process(job())).resolves.toBeUndefined();

    expectSettled();
    expect(logged.mock.calls).toEqual([
      [
        { eventId: EVENT_ID },
        'review alert dropped: every manager was refused',
      ],
    ]);
  });

  it('settles the alert with an error line when there are no managers', async () => {
    findManagers.mockResolvedValue([]);

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
    expectSettled();
    expect(logged.mock.calls).toEqual([
      [{ eventId: EVENT_ID }, 'review alert dropped: there are no managers'],
    ]);
  });

  it.each([
    ['the sender is refused', smtpRefusal('MAIL FROM')],
    ['SMTP is down', new Error('smtp is down')],
  ])('leaves the alert unsettled for a retry when %s', async (_case, error) => {
    send.mockRejectedValue(error);

    await expect(worker.process(job())).rejects.toBe(error);

    expect(updateMany).not.toHaveBeenCalled();
  });

  it('retries only the database write after the email was sent', async () => {
    jest.useFakeTimers();
    updateMany.mockRejectedValueOnce(new Error('database unavailable'));

    const processed = worker.process(job());
    await jest.advanceTimersByTimeAsync(250);
    await processed;
    jest.useRealTimers();

    expect(send).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledTimes(2);
  });

  it('rejects a job it does not handle', async () => {
    await expect(worker.process(job('other'))).rejects.toThrow(
      'Unsupported review alert job: other',
    );
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('logs a failed attempt without the recipients', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    worker.onFailed(job(), smtpRefusal('MAIL FROM'));

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        job: SEND_REVIEW_ALERT_JOB,
        responseCode: 550,
      }),
      'review alert job failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('mia@example.com');
  });

  it('logs a worker error through the redacting logger', () => {
    worker.onError(new Error('connection lost'));

    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error' }),
      'review alert worker error',
    );
  });
});
