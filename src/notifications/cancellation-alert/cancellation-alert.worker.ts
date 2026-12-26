import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';

import type { EmailMessage } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ManagerMailService } from '../manager-mail/manager-mail.service';
import { jobFailureLog } from '../queue/job-failure';
import { retryWrite } from '../queue/retry-write';
import {
  CANCELLATION_ALERT_QUEUE,
  type CancellationAlertJob,
  SEND_CANCELLATION_ALERT_JOB,
} from './cancellation-alert.queue';

const SHIPMENT_SELECT = {
  id: true,
  cancellationAlertDueAt: true,
  items: {
    orderBy: { id: 'asc' },
    select: {
      quantity: true,
      productName: true,
      size: true,
      color: true,
      skuCode: true,
    },
  },
} satisfies Prisma.OrderSelect;

type CancelledShipment = Prisma.OrderGetPayload<{
  select: typeof SHIPMENT_SELECT;
}>;

const cancellationAlert = ({
  id,
  items,
}: CancelledShipment): Omit<EmailMessage, 'to'> => ({
  subject: 'Do not ship a cancelled order',
  text: [
    'The client cancelled an order that was being prepared. Do not ship it.',
    '',
    `Order: ${id}`,
    ...items.map(
      ({ quantity, productName, size, color, skuCode }) =>
        `${quantity} x ${productName}, ${size}, ${color} (${skuCode})`,
    ),
  ].join('\n'),
});

@Injectable()
@Processor(CANCELLATION_ALERT_QUEUE, { concurrency: 5 })
export class CancellationAlertWorker extends WorkerHost {
  private readonly logger = new Logger(CancellationAlertWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly managers: ManagerMailService,
  ) {
    super();
  }

  async process(job: Job<CancellationAlertJob>): Promise<void> {
    if (job.name !== SEND_CANCELLATION_ALERT_JOB) {
      throw new Error(`Unsupported cancellation alert job: ${job.name}`);
    }

    const order = await this.prisma.order.findUnique({
      where: { id: job.data.orderId },
      select: SHIPMENT_SELECT,
    });
    if (!order?.cancellationAlertDueAt) return;

    const dropped = await this.managers.send(cancellationAlert(order));
    if (dropped) {
      this.logger.error(
        { orderId: order.id },
        `cancellation alert dropped: ${dropped}`,
      );
    }
    await this.clearDueMark(order.id);
  }

  // SQL, because Prisma would also move updated_at, and the client would see a
  // change to the order that never happened.
  private async clearDueMark(orderId: string): Promise<void> {
    await retryWrite(() =>
      this.prisma.$executeRaw(
        Prisma.sql`UPDATE orders SET cancellation_alert_due_at = NULL WHERE id = ${orderId}::uuid`,
      ),
    );
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<CancellationAlertJob> | undefined, error: Error): void {
    this.logger.warn(
      jobFailureLog(job, error),
      'cancellation alert job failed',
    );
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'cancellation alert worker error',
    );
  }
}
