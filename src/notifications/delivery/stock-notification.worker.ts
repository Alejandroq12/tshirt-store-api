import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { OrderStatus, StockNotificationDropReason } from '@prisma/client';
import type { Job } from 'bullmq';

import { MailService } from '../../mail/mail.service';
import { isRecipientRefused } from '../../mail/recipient-refusal';
import { jobFailureLog } from '../queue/job-failure';
import { PrismaService } from '../../prisma/prisma.service';
import { LOW_STOCK_THRESHOLD } from '../stock-cycle/stock-cycle.service';
import {
  SEND_STOCK_NOTIFICATION_JOB,
  STOCK_NOTIFICATION_QUEUE,
  type StockNotificationJob,
} from '../stock-notification.queue';

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  );

// SMTP has accepted the email by the time sent_at is written. A failed write
// that reaches BullMQ reruns the whole job, which sends the email again, so a
// short database blip is retried here. The waits stay well inside BullMQ's
// 30 s job lock.
export const RECORD_SENT_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

@Injectable()
@Processor(STOCK_NOTIFICATION_QUEUE, { concurrency: 5 })
export class StockNotificationWorker extends WorkerHost {
  private readonly logger = new Logger(StockNotificationWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {
    super();
  }

  async process(job: Job<StockNotificationJob>): Promise<void> {
    if (job.name !== SEND_STOCK_NOTIFICATION_JOB) {
      throw new Error(`Unsupported stock notification job: ${job.name}`);
    }

    const notification = await this.prisma.stockNotification.findUnique({
      where: { id: job.data.notificationId },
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

    if (!notification || notification.sentAt || notification.droppedAt) return;

    const stockAtSend = notification.product.skus.reduce(
      (total, { stockQuantity }) => total + stockQuantity,
      0,
    );
    const dropReason = await this.dropReason(notification, stockAtSend);
    if (dropReason) {
      await this.drop(notification.id, dropReason);
      return;
    }

    const image = notification.product.images[0];
    if (!image) throw new Error('Low-stock product has no fallback image');

    const productName = escapeHtml(notification.product.name);
    const imageUrl = escapeHtml(image.url);

    try {
      await this.mail.send({
        to: notification.client.email,
        subject: `${notification.product.name} is low in stock`,
        text: `${notification.product.name} is low in stock. Product image: ${image.url}`,
        html: `<p>${productName} is low in stock.</p><img src="${imageUrl}" alt="${productName}">`,
      });
    } catch (error) {
      // Retrying a refused recipient only repeats the refusal every five
      // minutes until the address changes.
      if (!isRecipientRefused(error)) throw error;
      await this.drop(
        notification.id,
        StockNotificationDropReason.RECIPIENT_REFUSED,
      );
      return;
    }

    await this.recordSent(notification.id, new Date(), stockAtSend);
  }

  // The audience rule of the threshold crossing, checked again because the
  // product, the like, the purchases and the stock may have changed since.
  private async dropReason(
    notification: {
      clientId: string;
      productId: string;
      product: { isActive: boolean; deletedAt: Date | null };
    },
    totalStock: number,
  ): Promise<StockNotificationDropReason | null> {
    const { clientId, productId, product } = notification;

    if (!product.isActive || product.deletedAt) {
      return StockNotificationDropReason.PRODUCT_UNAVAILABLE;
    }
    if (totalStock > LOW_STOCK_THRESHOLD) {
      return StockNotificationDropReason.RESTOCKED;
    }

    const [like, purchases] = await Promise.all([
      this.prisma.productLike.findUnique({
        where: { clientId_productId: { clientId, productId } },
        select: { clientId: true },
      }),
      this.prisma.orderItem.count({
        where: {
          productId,
          order: {
            clientId,
            paidAt: { not: null },
            status: { not: OrderStatus.CANCELLED },
          },
        },
      }),
    ]);

    if (!like) return StockNotificationDropReason.NOT_LIKED;
    if (purchases > 0) return StockNotificationDropReason.PURCHASED;
    return null;
  }

  private async drop(
    id: string,
    dropReason: StockNotificationDropReason,
  ): Promise<void> {
    await this.prisma.stockNotification.updateMany({
      where: { id, sentAt: null, droppedAt: null },
      data: { droppedAt: new Date(), dropReason },
    });
    this.logger.log(
      { notificationId: id, dropReason },
      'stock notification dropped',
    );
  }

  private async recordSent(
    id: string,
    sentAt: Date,
    stockAtSend: number,
  ): Promise<void> {
    for (const delay of [...RECORD_SENT_RETRY_DELAYS_MS, null]) {
      try {
        await this.prisma.stockNotification.updateMany({
          where: { id, sentAt: null },
          data: { sentAt, stockAtSend },
        });
        return;
      } catch (error) {
        if (delay === null) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<StockNotificationJob> | undefined, error: Error): void {
    this.logger.warn(
      jobFailureLog(job, error),
      'stock notification job failed',
    );
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'stock notification worker error',
    );
  }
}
