import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';

import type { MailService } from '../../mail/mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from './refund-email.queue';
import { RefundEmailWorker } from './refund-email.worker';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';

const job = (name = SEND_REFUND_EMAIL_JOB) =>
  ({
    id: `refund-email-${EVENT_ID}`,
    name,
    attemptsMade: 1,
    data: { eventId: EVENT_ID },
  }) as Job<RefundEmailJob>;

const orderRefund = {
  id: EVENT_ID,
  refundedAt: new Date(),
  reviewRequiredAt: null as Date | null,
  refundEmailSettledAt: null as Date | null,
  payload: {
    type: 'payment_intent.succeeded',
    data: { object: { amount_received: 4498, currency: 'usd' } },
  },
  order: {
    id: ORDER_ID,
    paidAt: null as Date | null,
    client: { email: 'ana@example.com' },
  },
};

const linkRefund = {
  ...orderRefund,
  payload: {
    type: 'checkout.session.completed',
    data: {
      object: {
        amount_total: 5000,
        currency: 'usd',
        customer_details: { email: 'buyer@example.com' },
        customer_email: null as string | null,
      },
    },
  },
  order: null,
};

const smtpRefusal = (command: string) =>
  Object.assign(new Error('550 <ana@example.com> rejected'), {
    code: 'EENVELOPE',
    command,
    responseCode: 550,
  });

describe('RefundEmailWorker', () => {
  const findUnique = jest.fn();
  const updateMany = jest.fn();
  const send = jest.fn();
  const worker = new RefundEmailWorker(
    {
      stripeWebhookEvent: { findUnique, updateMany },
    } as unknown as PrismaService,
    { send } as unknown as MailService,
  );

  const expectSettled = () => {
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: EVENT_ID, refundEmailSettledAt: null },
      data: { refundEmailSettledAt: expect.any(Date) as Date },
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue(orderRefund);
    updateMany.mockResolvedValue({ count: 1 });
    send.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('writes to the client of the order and settles the email after sending it', async () => {
    await worker.process(job());

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      to: 'ana@example.com',
      subject: 'Your payment was refunded',
      text:
        `Your order ${ORDER_ID} could not be completed, so we refunded your payment of 44.98 USD in full. ` +
        'Your bank may take 5 to 10 business days to show it.',
    });
    expectSettled();
    expect(send.mock.invocationCallOrder[0]).toBeLessThan(
      updateMany.mock.invocationCallOrder[0],
    );
  });

  it('says the order was cancelled when it had been paid', async () => {
    findUnique.mockResolvedValue({
      ...orderRefund,
      order: { ...orderRefund.order, paidAt: new Date() },
    });

    await worker.process(job());

    expect(send).toHaveBeenCalledWith({
      to: 'ana@example.com',
      subject: 'Your payment was refunded',
      text:
        `Your order ${ORDER_ID} was cancelled, so we refunded your payment of 44.98 USD in full. ` +
        'Your bank may take 5 to 10 business days to show it.',
    });
  });

  it('writes to the checkout email, without an order id, for a Payment Link sale', async () => {
    findUnique.mockResolvedValue(linkRefund);

    await worker.process(job());

    expect(send).toHaveBeenCalledWith({
      to: 'buyer@example.com',
      subject: 'Your payment was refunded',
      text:
        'Your order could not be completed, so we refunded your payment of 50.00 USD in full. ' +
        'Your bank may take 5 to 10 business days to show it.',
    });
    expectSettled();
  });

  it('takes the session email when Stripe sends no customer details', async () => {
    const session = {
      ...linkRefund.payload.data.object,
      customer_details: null,
      customer_email: 'session@example.com',
    };
    findUnique.mockResolvedValue({
      ...linkRefund,
      payload: { ...linkRefund.payload, data: { object: session } },
    });

    await worker.process(job());

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'session@example.com' }),
    );
  });

  it.each([
    ['an event that no longer exists', null],
    ['a refund Stripe has not confirmed', { ...orderRefund, refundedAt: null }],
    [
      'an email already settled',
      { ...orderRefund, refundEmailSettledAt: new Date() },
    ],
    ['a payment in review', { ...orderRefund, reviewRequiredAt: new Date() }],
  ])('sends nothing for %s', async (_case, stored) => {
    findUnique.mockResolvedValue(stored);

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('settles the email when the server refuses the recipient for good', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    send.mockRejectedValue(smtpRefusal('RCPT TO'));

    await expect(worker.process(job())).resolves.toBeUndefined();

    expectSettled();
    expect(log.mock.calls).toEqual([
      [{ eventId: EVENT_ID }, 'refund email dropped: recipient refused'],
    ]);
  });

  it.each([
    ['the sender is refused', smtpRefusal('MAIL FROM')],
    ['SMTP is down', new Error('smtp is down')],
  ])('leaves the email unsettled for a retry when %s', async (_case, error) => {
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
      'Unsupported refund email job: other',
    );
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('logs a failed attempt without the recipient', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    worker.onFailed(job(), smtpRefusal('MAIL FROM'));

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        job: SEND_REFUND_EMAIL_JOB,
        responseCode: 550,
      }),
      'refund email job failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ana@example.com');
  });

  it('logs a worker error through the redacting logger', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    worker.onError(new Error('connection lost'));

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error' }),
      'refund email worker error',
    );
  });
});
