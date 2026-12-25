import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma, UserRole } from '@prisma/client';
import type Stripe from 'stripe';

import { fromMinorUnits } from '../../common/money/minor-units';
import type { EnvironmentVariables } from '../../config/env.validation';
import { StockLedgerService } from '../../notifications/stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import { PaymentRefundProducer } from '../../notifications/payment-refund/payment-refund.producer';
import { isUniqueViolation } from '../../prisma/prisma-errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  FinalPaymentFailure,
  isDueForReview,
  mismatchFailure,
  missingDataFailure,
  PaymentReviewFailure,
  temporaryFailure,
} from './settlement/payment-failures';
import {
  PaidStockService,
  type StockMutation,
} from './settlement/paid-stock.service';
import { PaymentIntentSettlementService } from './settlement/payment-intent-settlement.service';
import {
  hasRecordedRefund,
  type ProcessedPayment,
  settledWithoutOrder,
} from './settlement/processed-payment';
import { StripeClient } from './stripe.client';

const PAYMENT_LINK_SELECT = {
  id: true,
  skuId: true,
  quantity: true,
  sku: { select: { productId: true } },
} satisfies Prisma.PaymentLinkSelect;

type SupportedStripeEvent =
  Stripe.CheckoutSessionCompletedEvent | Stripe.PaymentIntentSucceededEvent;

const isSupportedEvent = (event: Stripe.Event): event is SupportedStripeEvent =>
  event.type === 'checkout.session.completed' ||
  event.type === 'payment_intent.succeeded';

const referencedId = (value: { id: string } | string | null): string | null =>
  typeof value === 'string' ? value : (value?.id ?? null);

@Injectable()
export class StripeWebhookService {
  private readonly logger = new Logger(StripeWebhookService.name);
  private readonly webhookSecret: string;
  // Stripe reports currencies in lowercase ISO 4217.
  private readonly stripeCurrency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
    private readonly ledger: StockLedgerService,
    private readonly paidStock: PaidStockService,
    private readonly intents: PaymentIntentSettlementService,
    private readonly notifications: StockNotificationProducer,
    private readonly refunds: PaymentRefundProducer,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.webhookSecret = config.get('STRIPE_WEBHOOK_SECRET', { infer: true });
    this.stripeCurrency = config
      .get('STORE_CURRENCY', { infer: true })
      .toLowerCase();
  }

  async receive(rawBody?: Buffer, signature?: string): Promise<void> {
    if (!rawBody || rawBody.length === 0 || !signature) {
      throw new BadRequestException();
    }

    let event: Stripe.Event;
    try {
      event = this.stripe.constructEvent(
        rawBody,
        signature,
        this.webhookSecret,
      );
    } catch {
      throw new BadRequestException();
    }

    if (!isSupportedEvent(event)) throw new BadRequestException();

    const storedEventId = await this.store(event);
    if (storedEventId === null) return;

    // Stripe already has its 204 coming; the stored event is retried by the
    // reconciliation scan. Log by id only: the reason is on the stored row,
    // and an error message may quote a database call.
    try {
      await this.process(storedEventId);
    } catch {
      this.logger.warn(
        {
          stripeEventId: event.id,
          eventType: event.type,
          storedEventId,
        },
        'Stripe event stored but not processed; left for reconciliation',
      );
    }
  }

  // Answers null when the event was already stored, so a repeat is acknowledged
  // without processing it again.
  private async store(event: SupportedStripeEvent): Promise<string | null> {
    const existing = await this.prisma.stripeWebhookEvent.findUnique({
      where: { stripeEventId: event.id },
      select: { id: true },
    });
    if (existing) return null;

    try {
      const stored = await this.prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          eventType: event.type,
          payload: event as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return stored.id;
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async process(storedEventId: string): Promise<void> {
    let committed: { notificationIds: string[]; refundEventIds: string[] };
    let received: SupportedStripeEvent | undefined;

    try {
      committed = await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw(
          Prisma.sql`SELECT id FROM stripe_webhook_events WHERE id = ${storedEventId}::uuid FOR UPDATE`,
        );

        const stored = await transaction.stripeWebhookEvent.findUnique({
          where: { id: storedEventId },
        });
        if (!stored || stored.processedAt || stored.reviewRequiredAt) {
          return { notificationIds: [], refundEventIds: [] };
        }

        const event = stored.payload as unknown as SupportedStripeEvent;
        received = event;
        const processed =
          event.type === 'payment_intent.succeeded'
            ? await this.intents.settle(transaction, event)
            : await this.processCheckoutSession(transaction, event);

        await transaction.stripeWebhookEvent.update({
          where: { id: stored.id },
          data: {
            orderId: processed.orderId,
            processedAt: new Date(),
            errorMessage: processed.reason ?? null,
            ...(processed.refundPaymentIntentId
              ? { refundPaymentIntentId: processed.refundPaymentIntentId }
              : {}),
          },
        });

        return {
          notificationIds: processed.notificationIds,
          refundEventIds: processed.refundPaymentIntentId ? [stored.id] : [],
        };
      });
    } catch (error) {
      if (
        error instanceof PaymentReviewFailure &&
        received &&
        isDueForReview(error, received)
      ) {
        await this.sendToReview(storedEventId, received.id, error.message);
        return;
      }
      await this.prisma.stripeWebhookEvent
        .updateMany({
          where: { id: storedEventId, processedAt: null },
          data: {
            errorMessage:
              error instanceof Error ? error.message : String(error),
          },
        })
        .catch(() => undefined);
      throw error;
    }

    await this.notifications.enqueue(committed.notificationIds);
    // After the commit, so Stripe is never called while row locks are held.
    await this.refunds.enqueue(committed.refundEventIds);
  }

  // Ends the attempt without an error, so neither the webhook nor the queue
  // reports or retries it. The log line is written once, by whoever marks it.
  private async sendToReview(
    storedEventId: string,
    stripeEventId: string,
    reason: string,
  ): Promise<void> {
    const { count } = await this.prisma.stripeWebhookEvent.updateMany({
      where: { id: storedEventId, processedAt: null, reviewRequiredAt: null },
      data: { reviewRequiredAt: new Date(), errorMessage: reason },
    });
    if (count === 1) {
      this.logger.error(
        { storedEventId, stripeEventId },
        'Stripe payment needs review',
      );
    }
  }

  private async processCheckoutSession(
    transaction: Prisma.TransactionClient,
    event: Stripe.CheckoutSessionCompletedEvent,
  ): Promise<ProcessedPayment> {
    const session = event.data.object;
    const stripePaymentLinkId = referencedId(session.payment_link);
    const email = session.customer_details?.email ?? session.customer_email;
    const chargedCents = session.amount_total;

    // This API creates Checkout Sessions only through Payment Links. A session
    // from any other integration on the account can never match, and leaving
    // it pending would retry it forever.
    if (!stripePaymentLinkId) {
      return settledWithoutOrder(
        'Checkout Session did not come from a Payment Link; no business action was applied',
      );
    }

    if (
      session.payment_status !== 'paid' ||
      !email ||
      chargedCents === null ||
      chargedCents <= 0
    ) {
      throw mismatchFailure('Checkout Session is missing payment data');
    }
    if (session.currency !== this.stripeCurrency) {
      throw mismatchFailure(
        'Checkout Session currency is not the store currency',
      );
    }

    const ordered = await this.sessionOrder(transaction, session.id);
    if (ordered) return ordered;

    const [link, client] = await Promise.all([
      transaction.paymentLink.findUnique({
        where: { stripePaymentLinkId },
        select: PAYMENT_LINK_SELECT,
      }),
      transaction.user.findFirst({
        where: { email: email.toLowerCase(), role: UserRole.CLIENT },
        select: { id: true },
      }),
    ]);
    if (!link || !client) {
      throw missingDataFailure('Checkout Session cannot be matched locally');
    }
    // Checked before the stock, so a charge a person must review is never
    // refunded on its own.
    if (chargedCents % link.quantity !== 0) {
      throw mismatchFailure('Checkout Session total is not a whole unit price');
    }

    const lines = [
      {
        skuId: link.skuId,
        productId: link.sku.productId,
        quantity: link.quantity,
      },
    ];
    await this.paidStock.lock(transaction, lines);
    // Another event of this payment may have settled it while this one waited
    // for the lock, so both outcomes are read again under it. Without that, a
    // sale of the last units would be refunded by the second event.
    const settled =
      (await this.sessionOrder(transaction, session.id)) ??
      (await this.refundedSession(transaction, session));
    if (settled) return settled;

    let stock: StockMutation;
    try {
      stock = await this.paidStock.take(transaction, lines);
    } catch (error) {
      if (!(error instanceof FinalPaymentFailure)) throw error;
      return this.settleLinkSaleForRefund(session, error);
    }
    const sku = stock.inventory.get(link.skuId);
    if (!sku) throw temporaryFailure('Payment Link SKU was not found');

    const totalAmount = fromMinorUnits(chargedCents);
    const unitPrice = fromMinorUnits(chargedCents / link.quantity);

    const order = await transaction.order.create({
      data: {
        clientId: client.id,
        status: OrderStatus.PAID,
        paymentMethod: PaymentMethod.PAYMENT_LINK,
        totalAmount,
        paymentLinkId: link.id,
        stripeCheckoutSessionId: session.id,
        paidAt: new Date(event.created * 1000),
        items: {
          create: {
            skuId: sku.id,
            productId: sku.productId,
            productName: sku.product.name,
            skuCode: sku.skuCode,
            size: sku.size,
            color: sku.color,
            unitPrice,
            quantity: link.quantity,
            lineTotal: totalAmount,
          },
        },
      },
      select: { id: true },
    });

    return {
      orderId: order.id,
      notificationIds: await this.ledger.evaluate(
        transaction,
        stock.transitions,
      ),
    };
  }

  private async sessionOrder(
    transaction: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<ProcessedPayment | null> {
    const order = await transaction.order.findUnique({
      where: { stripeCheckoutSessionId: sessionId },
      select: { id: true },
    });

    return order ? { orderId: order.id, notificationIds: [] } : null;
  }

  private async refundedSession(
    transaction: Prisma.TransactionClient,
    session: Stripe.Checkout.Session,
  ): Promise<ProcessedPayment | null> {
    const paymentIntentId = referencedId(session.payment_intent);
    if (
      !paymentIntentId ||
      !(await hasRecordedRefund(transaction, paymentIntentId))
    ) {
      return null;
    }

    return settledWithoutOrder(
      'Checkout Session payment was already refunded; no order was created',
    );
  }

  // A Payment Link sale creates its order only when it is served, so there is
  // no order to cancel; the money to return is the session's Payment Intent.
  private settleLinkSaleForRefund(
    session: Stripe.Checkout.Session,
    failure: FinalPaymentFailure,
  ): ProcessedPayment {
    const paymentIntentId = referencedId(session.payment_intent);
    if (!paymentIntentId) {
      throw mismatchFailure('Checkout Session has no Payment Intent to refund');
    }

    return {
      orderId: null,
      notificationIds: [],
      reason: `${failure.message}; no order was created and the payment is refunded`,
      refundPaymentIntentId: paymentIntentId,
    };
  }
}
