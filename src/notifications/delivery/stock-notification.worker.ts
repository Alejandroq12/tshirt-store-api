import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { OrderStatus, StockNotificationDropReason } from '@prisma/client';
import type { Job } from 'bullmq';

import { type EmailMessage, MailService } from '../../mail/mail.service';
import { isRecipientRefused } from '../../mail/recipient-refusal';
import { jobFailureLog } from '../queue/job-failure';
import { retryWrite } from '../queue/retry-write';
import { PrismaService } from '../../prisma/prisma.service';
import { isOnSale } from '../../products/on-sale';
import { LOW_STOCK_THRESHOLD } from '../stock-cycle/stock-cycle.service';
import {
  SEND_STOCK_NOTIFICATION_JOB,
  STOCK_NOTIFICATION_QUEUE,
  type StockNotificationJob,
} from './stock-notification.queue';

const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character]);

const lowStockEmail = (
  to: string,
  productName: string,
  imageUrl: string,
): EmailMessage => {
  const htmlName = escapeHtml(productName);

  return {
    to,
    subject: `${productName} is low in stock`,
    text: `${productName} is low in stock. Product image: ${imageUrl}`,
    html: `<p>${htmlName} is low in stock.</p><img src="${escapeHtml(imageUrl)}" alt="${htmlName}">`,
  };
};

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

    try {
      await this.mail.send(
        lowStockEmail(
          notification.client.email,
          notification.product.name,
          image.url,
        ),
      );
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

    if (!isOnSale(product)) {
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
    const { count } = await this.prisma.stockNotification.updateMany({
      where: { id, sentAt: null, droppedAt: null },
      data: { droppedAt: new Date(), dropReason },
    });
    // Another attempt may have sent or dropped it since it was read.
    if (count === 1) {
      this.logger.log(
        { notificationId: id, dropReason },
        'stock notification dropped',
      );
    }
  }

  private async recordSent(
    id: string,
    sentAt: Date,
    stockAtSend: number,
  ): Promise<void> {
    await retryWrite(() =>
      this.prisma.stockNotification.updateMany({
        where: { id, sentAt: null },
        data: { sentAt, stockAtSend },
      }),
    );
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
