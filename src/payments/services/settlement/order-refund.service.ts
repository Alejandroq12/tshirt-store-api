import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { type PaidEvent, paymentOf } from './event-payment';

// Records the refund of an order that was paid, inside the transaction that
// cancels it. The refund queue calls Stripe after the commit.
@Injectable()
export class OrderRefundService {
  private readonly logger = new Logger(OrderRefundService.name);

  /**
   * Answers the id of the event that now carries the refund, or null when there
   * is none to carry it: the cancellation stands and the money goes back by
   * hand.
   *
   * The payment is read from the event and not from the order, because a Payment
   * Link order stores no Payment Intent. Several events may report one payment;
   * they name the same intent, so the oldest one serves.
   */
  async record(
    transaction: Prisma.TransactionClient,
    orderId: string,
    reason: string,
  ): Promise<string | null> {
    const event = await transaction.stripeWebhookEvent.findFirst({
      where: { orderId, processedAt: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, payload: true },
    });
    const refundPaymentIntentId = event
      ? paymentOf(event.payload as unknown as PaidEvent).paymentIntentId
      : null;
    if (!event || !refundPaymentIntentId) {
      this.logger.error(
        { orderId },
        'cancelled order has no stored payment to refund',
      );
      return null;
    }

    await transaction.stripeWebhookEvent.update({
      where: { id: event.id },
      data: { refundPaymentIntentId, errorMessage: reason },
    });
    return event.id;
  }
}
