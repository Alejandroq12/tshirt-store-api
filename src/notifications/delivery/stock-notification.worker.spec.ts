import { Logger } from '@nestjs/common';
import { OrderStatus, StockNotificationDropReason } from '@prisma/client';
import type { Job } from 'bullmq';

import type { MailService } from '../../mail/mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  SEND_STOCK_NOTIFICATION_JOB,
  type StockNotificationJob,
} from './stock-notification.queue';
import { RECORD_SENT_RETRY_DELAYS_MS } from '../queue/retry-write';
import { StockNotificationWorker } from './stock-notification.worker';

const NOTIFICATION_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-09-04T12:00:00.000Z');

const job = (name = SEND_STOCK_NOTIFICATION_JOB) =>
  ({
    name,
    data: { notificationId: NOTIFICATION_ID },
  }) as Job<StockNotificationJob>;

describe('StockNotificationWorker', () => {
  const findUnique = jest.fn();
  const updateMany = jest.fn();
  const send = jest.fn();
  const findLike = jest.fn();
  const countPurchases = jest.fn();
  const prisma = {
    stockNotification: { findUnique, updateMany },
    productLike: { findUnique: findLike },
    orderItem: { count: countPurchases },
  } as unknown as PrismaService;
  const mail = { send } as unknown as MailService;
  const worker = new StockNotificationWorker(prisma, mail);

  const notification = {
    id: NOTIFICATION_ID,
    sentAt: null,
    droppedAt: null,
    clientId: CLIENT_ID,
    productId: PRODUCT_ID,
    client: { email: 'client@example.com' },
    product: {
      name: 'Classic Crew',
      isActive: true,
      deletedAt: null,
      skus: [{ stockQuantity: 2 }, { stockQuantity: 1 }],
      images: [{ url: 'https://cdn.example.com/classic.webp' }],
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue(notification);
    send.mockResolvedValue(undefined);
    updateMany.mockResolvedValue({ count: 1 });
    findLike.mockResolvedValue({ clientId: CLIENT_ID });
    countPurchases.mockResolvedValue(0);
  });

  it('sends the current recipient a product image and records the current stock', async () => {
    await worker.process(job());

    expect(findUnique).toHaveBeenCalledWith({
      where: { id: NOTIFICATION_ID },
      select: {
        id: true,
        sentAt: true,
        droppedAt: true,
        clientId: true,
        productId: true,
        client: { select: { email: true } },
        product: {
          select: {
            name: true,
            isActive: true,
            deletedAt: true,
            skus: { select: { stockQuantity: true } },
            images: {
              where: { isFallback: true },
              orderBy: [
                { isProductPrimary: 'desc' },
                { createdAt: 'asc' },
                { id: 'asc' },
              ],
              take: 1,
              select: { url: true },
            },
          },
        },
      },
    });
    expect(send).toHaveBeenCalledWith({
      to: 'client@example.com',
      subject: 'Classic Crew is low in stock',
      text: expect.stringContaining(
        'https://cdn.example.com/classic.webp',
      ) as string,
      html: expect.stringContaining(
        '<img src="https://cdn.example.com/classic.webp"',
      ) as string,
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: NOTIFICATION_ID, sentAt: null },
      data: { sentAt: expect.any(Date) as Date, stockAtSend: 3 },
    });
  });

  describe('when the audience no longer holds at send time', () => {
    const expectDropped = (dropReason: StockNotificationDropReason) => {
      expect(send).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: NOTIFICATION_ID, sentAt: null, droppedAt: null },
        data: { droppedAt: expect.any(Date) as Date, dropReason },
      });
    };

    it('drops it when the product is no longer active', async () => {
      findUnique.mockResolvedValue({
        ...notification,
        product: { ...notification.product, isActive: false },
      });

      await worker.process(job());

      expectDropped(StockNotificationDropReason.PRODUCT_UNAVAILABLE);
    });

    it('drops it when the product was retired', async () => {
      findUnique.mockResolvedValue({
        ...notification,
        product: { ...notification.product, deletedAt: NOW },
      });

      await worker.process(job());

      expectDropped(StockNotificationDropReason.PRODUCT_UNAVAILABLE);
    });

    it('drops it when total stock is above the threshold again', async () => {
      findUnique.mockResolvedValue({
        ...notification,
        product: {
          ...notification.product,
          skus: [{ stockQuantity: 3 }, { stockQuantity: 1 }],
        },
      });

      await worker.process(job());

      expectDropped(StockNotificationDropReason.RESTOCKED);
    });

    it('drops it when the client no longer likes the product', async () => {
      findLike.mockResolvedValue(null);

      await worker.process(job());

      expect(findLike).toHaveBeenCalledWith({
        where: {
          clientId_productId: { clientId: CLIENT_ID, productId: PRODUCT_ID },
        },
        select: { clientId: true },
      });
      expectDropped(StockNotificationDropReason.NOT_LIKED);
    });

    it('drops it when the client has bought the product', async () => {
      countPurchases.mockResolvedValue(1);

      await worker.process(job());

      expect(countPurchases).toHaveBeenCalledWith({
        where: {
          productId: PRODUCT_ID,
          order: {
            clientId: CLIENT_ID,
            paidAt: { not: null },
            status: { not: OrderStatus.CANCELLED },
          },
        },
      });
      expectDropped(StockNotificationDropReason.PURCHASED);
    });

    it.each([
      ['logs the drop once the row is marked', 1, 1],
      ['logs nothing when another attempt already settled the row', 0, 0],
    ])('%s', async (_name, count, logged) => {
      const log = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      findLike.mockResolvedValue(null);
      updateMany.mockResolvedValue({ count });

      await worker.process(job());

      expect(log).toHaveBeenCalledTimes(logged);
      log.mockRestore();
    });
  });

  it('uses a fallback image when it is the best available product image', async () => {
    findUnique.mockResolvedValue({
      ...notification,
      product: {
        ...notification.product,
        images: [{ url: 'https://cdn.example.com/fallback.png' }],
      },
    });

    await worker.process(job());

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        html: expect.stringContaining(
          'https://cdn.example.com/fallback.png',
        ) as string,
      }),
    );
  });

  it('escapes the product name and image URL in the HTML body only', async () => {
    const name = `Tom & Jerry <Limited> "Crew" Tee's`;
    const url = 'https://cdn.example.com/a.webp?v=1&w="2"';
    findUnique.mockResolvedValue({
      ...notification,
      product: { ...notification.product, name, images: [{ url }] },
    });

    await worker.process(job());

    const escapedName =
      'Tom &amp; Jerry &lt;Limited&gt; &quot;Crew&quot; Tee&#39;s';
    expect(send).toHaveBeenCalledWith({
      to: 'client@example.com',
      subject: `${name} is low in stock`,
      text: `${name} is low in stock. Product image: ${url}`,
      html:
        `<p>${escapedName} is low in stock.</p>` +
        '<img src="https://cdn.example.com/a.webp?v=1&amp;w=&quot;2&quot;" ' +
        `alt="${escapedName}">`,
    });
  });

  it('does not send a notification that is already complete', async () => {
    findUnique.mockResolvedValue({ ...notification, sentAt: NOW });

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('does not send a notification that was dropped', async () => {
    findUnique.mockResolvedValue({ ...notification, droppedAt: NOW });

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('does not send when the outbox row no longer exists', async () => {
    findUnique.mockResolvedValue(null);

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
  });

  it('leaves the row pending and propagates an email failure for BullMQ to retry', async () => {
    const failure = new Error('SMTP unavailable');
    send.mockRejectedValue(failure);

    await expect(worker.process(job())).rejects.toBe(failure);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('drops the row without retrying when SMTP refuses the recipient for good', async () => {
    send.mockRejectedValue(
      Object.assign(new Error('550 5.1.1 Recipient address rejected'), {
        code: 'EENVELOPE',
        command: 'RCPT TO',
        responseCode: 550,
      }),
    );

    await expect(worker.process(job())).resolves.toBeUndefined();
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: NOTIFICATION_ID, sentAt: null, droppedAt: null },
      data: {
        droppedAt: expect.any(Date) as Date,
        dropReason: StockNotificationDropReason.RECIPIENT_REFUSED,
      },
    });
  });

  it('keeps retrying when SMTP refuses the sender with the same code', async () => {
    const failure = Object.assign(new Error('550 5.7.1 Sender rejected'), {
      code: 'EENVELOPE',
      command: 'MAIL FROM',
      responseCode: 550,
    });
    send.mockRejectedValue(failure);

    await expect(worker.process(job())).rejects.toBe(failure);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('keeps retrying a temporary refusal of the recipient', async () => {
    const failure = Object.assign(new Error('450 4.2.1 Mailbox busy'), {
      code: 'EENVELOPE',
      command: 'RCPT TO',
      responseCode: 450,
    });
    send.mockRejectedValue(failure);

    await expect(worker.process(job())).rejects.toBe(failure);
    expect(updateMany).not.toHaveBeenCalled();
  });

  describe('after SMTP accepted the email', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('retries recording it rather than letting BullMQ send it again', async () => {
      jest.useFakeTimers();
      updateMany
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce({ count: 1 });

      const processing = worker.process(job());
      await jest.advanceTimersByTimeAsync(RECORD_SENT_RETRY_DELAYS_MS[0]);

      await expect(processing).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(updateMany.mock.calls[1]).toEqual(updateMany.mock.calls[0]);
    });

    it('fails the job once the database stays unreachable', async () => {
      jest.useFakeTimers();
      const failure = new Error('database unreachable');
      updateMany.mockRejectedValue(failure);

      const processing = worker.process(job());
      const settled = expect(processing).rejects.toBe(failure);
      await jest.advanceTimersByTimeAsync(
        RECORD_SENT_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0),
      );

      await settled;
      expect(updateMany).toHaveBeenCalledTimes(
        RECORD_SENT_RETRY_DELAYS_MS.length + 1,
      );
    });
  });

  it('refuses to send without the required product image', async () => {
    findUnique.mockResolvedValue({
      ...notification,
      product: { ...notification.product, images: [] },
    });

    await expect(worker.process(job())).rejects.toThrow(
      'Low-stock product has no fallback image',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects jobs from an unknown queue protocol', async () => {
    await expect(worker.process(job('unknown'))).rejects.toThrow(
      'Unsupported stock notification job: unknown',
    );
  });

  it('logs a failed job through the logger without the error message', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const rejected = Object.assign(
      new Error('550 5.1.1 <ana@example.com>: Recipient address rejected'),
      { code: 'EENVELOPE', responseCode: 550 },
    );

    worker.onFailed(
      {
        id: 'notification-1',
        name: SEND_STOCK_NOTIFICATION_JOB,
        attemptsMade: 5,
      } as Job<StockNotificationJob>,
      rejected,
    );

    expect(warn).toHaveBeenCalledWith(
      {
        jobId: 'notification-1',
        job: SEND_STOCK_NOTIFICATION_JOB,
        attemptsMade: 5,
        error: 'Error',
        code: 'EENVELOPE',
        responseCode: 550,
      },
      'stock notification job failed',
    );
    warn.mockRestore();
  });

  it('logs a worker connection error through the logger', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    worker.onError(
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    );

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error', code: 'ECONNREFUSED' }),
      'stock notification worker error',
    );
    error.mockRestore();
  });
});
