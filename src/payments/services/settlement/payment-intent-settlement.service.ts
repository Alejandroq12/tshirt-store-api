import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';
import type Stripe from 'stripe';

import { takePaidItems } from '../../../cart/paid-items';
import { toMinorUnits } from '../../../common/money/minor-units';
import type { EnvironmentVariables } from '../../../config/env.validation';
import { StockLedgerService } from '../../../notifications/stock-cycle/stock-ledger.service';
import { recordStatusChange } from '../../../orders/order-status-change';
import { orderIdOf } from './event-payment';
import { PaidStockService } from './paid-stock.service';
import {
  FinalPaymentFailure,
  mismatchFailure,
  missingDataFailure,
  temporaryFailure,
} from './payment-failures';
import {
  hasRecordedRefund,
  type ProcessedPayment,
  settledWithoutOrder,
} from './processed-payment';

const ORDER_FOR_PAYMENT_SELECT = {
  id: true,
  clientId: true,
  status: true,
  totalAmount: true,
  paymentMethod: true,
  stripePaymentIntentId: true,
  paidAt: true,
  items: {
    orderBy: { skuId: 'asc' },
    select: { skuId: true, productId: true, quantity: true },
  },
} satisfies Prisma.OrderSelect;

type OrderForPayment = Prisma.OrderGetPayload<{
  select: typeof ORDER_FOR_PAYMENT_SELECT;
}>;

// The order was cancelled while pending and its own intent was paid
// afterwards. An intent id the order does not hold yet may still be
// written by the request that created it, so that case is retried.
const wasCancelledBeforePayment = (
  order: OrderForPayment,
  intent: Stripe.PaymentIntent,
): boolean =>
  order.status === OrderStatus.CANCELLED &&
  order.stripePaymentIntentId === intent.id;

const requirePendingOrder = (
  order: OrderForPayment,
  intent: Stripe.PaymentIntent,
): void => {
  if (
    order.status !== OrderStatus.PENDING ||
    order.stripePaymentIntentId !== intent.id
  ) {
    const message = 'Payment Intent order cannot be paid';
    throw order.stripePaymentIntentId === null
      ? missingDataFailure(message)
      : mismatchFailure(message);
  }
};

// Settles a payment_intent.succeeded event inside the webhook's transaction.
@Injectable()
export class PaymentIntentSettlementService {
  // Stripe reports currencies in lowercase ISO 4217.
  private readonly stripeCurrency: string;

  constructor(
    private readonly paidStock: PaidStockService,
    private readonly ledger: StockLedgerService,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.stripeCurrency = config
      .get('STORE_CURRENCY', { infer: true })
      .toLowerCase();
  }

  async settle(
    transaction: Prisma.TransactionClient,
    event: Stripe.PaymentIntentSucceededEvent,
  ): Promise<ProcessedPayment> {
    const intent = event.data.object;

    if (intent.status !== 'succeeded') {
      throw mismatchFailure('Payment Intent event is missing payment data');
    }

    const order = await this.findOrder(transaction, event);
    if (!order) {
      return settledWithoutOrder(
        'Payment Intent is not associated with a local order; no business action was applied',
      );
    }
    if (order.paymentMethod !== PaymentMethod.PAYMENT_INTENT) {
      throw mismatchFailure('Payment Intent order was not found');
    }

    // paidAt stays set once this intent paid the order, through processing,
    // shipping and a later cancellation, so a repeat is settled in each.
    if (order.paidAt !== null && order.stripePaymentIntentId === intent.id) {
      return { orderId: order.id, notificationIds: [] };
    }

    const cancelledBeforePayment = wasCancelledBeforePayment(order, intent);
    if (!cancelledBeforePayment) requirePendingOrder(order, intent);
    // Checked before a refund is recorded and before the stock is locked.
    this.requireOrderTotal(order, intent);

    return cancelledBeforePayment
      ? this.refundCancelledOrder(transaction, order.id, intent.id)
      : this.pay(transaction, order, intent.id, new Date(event.created * 1000));
  }

  // An intent that names no order of this store is matched by its id. Looking up
  // a value that is not a UUID would throw and keep the event pending forever.
  private findOrder(
    transaction: Prisma.TransactionClient,
    event: Stripe.PaymentIntentSucceededEvent,
  ): Promise<OrderForPayment | null> {
    const orderId = orderIdOf(event);

    return transaction.order.findUnique({
      where: orderId
        ? { id: orderId }
        : { stripePaymentIntentId: event.data.object.id },
      select: ORDER_FOR_PAYMENT_SELECT,
    });
  }

  private requireOrderTotal(
    order: OrderForPayment,
    intent: Stripe.PaymentIntent,
  ): void {
    if (intent.currency !== this.stripeCurrency) {
      throw mismatchFailure(
        'Payment Intent currency is not the store currency',
      );
    }
    if (intent.amount_received !== toMinorUnits(order.totalAmount)) {
      throw mismatchFailure('Payment Intent amount is not the order total');
    }
  }

  // Two events that both pass this check cannot both commit: the second
  // breaks uq_webhook_refund_intent, and its retry is settled here.
  private async refundCancelledOrder(
    transaction: Prisma.TransactionClient,
    orderId: string,
    paymentIntentId: string,
  ): Promise<ProcessedPayment> {
    if (await hasRecordedRefund(transaction, paymentIntentId)) {
      return {
        orderId,
        notificationIds: [],
        reason:
          'Payment Intent was already refunded; no second refund was recorded',
      };
    }

    return {
      orderId,
      notificationIds: [],
      reason:
        'Payment Intent order was already cancelled; the payment is refunded',
      refundPaymentIntentId: paymentIntentId,
    };
  }

  private async pay(
    transaction: Prisma.TransactionClient,
    order: OrderForPayment,
    paymentIntentId: string,
    paidAt: Date,
  ): Promise<ProcessedPayment> {
    await this.paidStock.lock(transaction, order.items);
    try {
      await this.paidStock.check(transaction, order.items);
    } catch (error) {
      if (!(error instanceof FinalPaymentFailure)) throw error;
      return this.cancelForRefund(
        transaction,
        order.id,
        paymentIntentId,
        error,
      );
    }

    const transitions = await this.paidStock.take(
      transaction,
      order.items,
      order.id,
    );
    await this.updatePendingOrder(transaction, order.id, paymentIntentId, {
      status: OrderStatus.PAID,
      stripePaymentIntentId: paymentIntentId,
      paidAt,
    });
    await recordStatusChange(transaction, {
      orderId: order.id,
      status: OrderStatus.PAID,
      changedBy: null,
      changedAt: paidAt,
    });
    await takePaidItems(transaction, order.clientId, order.items);

    return {
      orderId: order.id,
      notificationIds: await this.ledger.evaluate(transaction, transitions),
    };
  }

  // The stock and the cart are left as they are: nothing was taken from them.
  // The guarded update fails when the client cancelled meanwhile, and the
  // retry then finds a cancelled order.
  private async cancelForRefund(
    transaction: Prisma.TransactionClient,
    orderId: string,
    paymentIntentId: string,
    failure: FinalPaymentFailure,
  ): Promise<ProcessedPayment> {
    const cancelledAt = new Date();
    await this.updatePendingOrder(transaction, orderId, paymentIntentId, {
      status: OrderStatus.CANCELLED,
      cancelledAt,
    });
    await recordStatusChange(transaction, {
      orderId,
      status: OrderStatus.CANCELLED,
      changedBy: null,
      changedAt: cancelledAt,
    });

    return {
      orderId,
      notificationIds: [],
      reason: `${failure.message}; the order was cancelled and the payment is refunded`,
      refundPaymentIntentId: paymentIntentId,
    };
  }

  private async updatePendingOrder(
    transaction: Prisma.TransactionClient,
    orderId: string,
    paymentIntentId: string,
    data: Prisma.OrderUncheckedUpdateManyInput,
  ): Promise<void> {
    const updated = await transaction.order.updateMany({
      where: {
        id: orderId,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        stripePaymentIntentId: paymentIntentId,
      },
      data,
    });
    if (updated.count !== 1) {
      throw temporaryFailure('Payment Intent order changed concurrently');
    }
  }
}
