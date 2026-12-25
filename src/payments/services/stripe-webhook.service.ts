import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma, UserRole } from '@prisma/client';
import { isUUID } from 'class-validator';
import type Stripe from 'stripe';

import { fromMinorUnits, toMinorUnits } from '../../common/money/minor-units';
import type { EnvironmentVariables } from '../../config/env.validation';
import {
  StockLedgerService,
  type StockTransition,
} from '../../notifications/stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import { PaymentRefundProducer } from '../../notifications/payment-refund/payment-refund.producer';
import { isUniqueViolation } from '../../prisma/prisma-errors';
import { PrismaService } from '../../prisma/prisma.service';
import { isOnSale } from '../../products/on-sale';
import { StripeClient } from './stripe.client';

const PAYMENT_LINK_SELECT = {
  id: true,
  skuId: true,
  quantity: true,
  sku: { select: { productId: true } },
} satisfies Prisma.PaymentLinkSelect;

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

const INVENTORY_SELECT = {
  id: true,
  productId: true,
  skuCode: true,
  size: true,
  color: true,
  price: true,
  stockQuantity: true,
  product: {
    select: { name: true, isActive: true, deletedAt: true },
  },
} satisfies Prisma.ProductSkuSelect;

type InventorySku = Prisma.ProductSkuGetPayload<{
  select: typeof INVENTORY_SELECT;
}>;

interface StockLine {
  skuId: string;
  productId: string;
  quantity: number;
}

interface LockedCartItem {
  id: string;
  skuId: string;
  quantity: number;
}

interface ProcessedPayment {
  orderId: string | null;
  notificationIds: string[];
  reason?: string;
  // Set when the payment can never become an order and Stripe must refund it.
  refundPaymentIntentId?: string;
}

interface StockMutation {
  inventory: Map<string, InventorySku>;
  transitions: StockTransition[];
}

type SupportedStripeEvent =
  Stripe.CheckoutSessionCompletedEvent | Stripe.PaymentIntentSucceededEvent;

const isSupportedEvent = (event: Stripe.Event): event is SupportedStripeEvent =>
  event.type === 'checkout.session.completed' ||
  event.type === 'payment_intent.succeeded';

const referencedId = (value: { id: string } | string | null): string | null =>
  typeof value === 'string' ? value : (value?.id ?? null);

// A retry may clear it, such as a concurrent change. The transaction rolls back
// and the event stays pending.
const temporaryFailure = (message: string): Error => new Error(message);

const WAIT_FOR_LOCAL_DATA_MS = 24 * 60 * 60_000;

// The payment cannot be settled without a person. retryForMs is how long after
// the event something outside this service may still fix it.
class PaymentReviewFailure extends Error {
  override readonly name = 'PaymentReviewFailure';

  constructor(
    message: string,
    readonly retryForMs: number,
  ) {
    super(message);
  }
}

// Measured from the date Stripe gave the event, not from the first attempt. A
// failure with no wait is due at once, even if the local clock runs behind.
const isDueForReview = (
  failure: PaymentReviewFailure,
  event: Stripe.Event,
): boolean =>
  failure.retryForMs === 0 ||
  Date.now() - event.created * 1000 >= failure.retryForMs;

// What Stripe charged does not fit the order or the link, and never will.
const mismatchFailure = (message: string): PaymentReviewFailure =>
  new PaymentReviewFailure(message, 0);

// A row this payment needs may still be written: the buyer signs up, or the
// request that created the intent stores its id.
const missingDataFailure = (message: string): PaymentReviewFailure =>
  new PaymentReviewFailure(message, WAIT_FOR_LOCAL_DATA_MS);

// The payment can never become an order, whatever a retry finds: the stock or
// the product that would serve it is gone.
class FinalPaymentFailure extends Error {
  override readonly name = 'FinalPaymentFailure';
}

const finalFailure = (message: string): FinalPaymentFailure =>
  new FinalPaymentFailure(message);

const settledWithoutOrder = (reason: string): ProcessedPayment => ({
  orderId: null,
  notificationIds: [],
  reason,
});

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
            ? await this.processPaymentIntent(transaction, event)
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

  private async processPaymentIntent(
    transaction: Prisma.TransactionClient,
    event: Stripe.PaymentIntentSucceededEvent,
  ): Promise<ProcessedPayment> {
    const intent = event.data.object;
    const orderId = intent.metadata.orderId;

    if (intent.status !== 'succeeded') {
      throw mismatchFailure('Payment Intent event is missing payment data');
    }

    // Every intent this API creates carries its order's UUID. Any other value
    // comes from elsewhere on the Stripe account and would make the lookup
    // throw, keeping the event pending forever, so match it by intent id.
    const order = await transaction.order.findUnique({
      where:
        orderId && isUUID(orderId)
          ? { id: orderId }
          : { stripePaymentIntentId: intent.id },
      select: ORDER_FOR_PAYMENT_SELECT,
    });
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
    // The order was cancelled while pending and its own intent was paid
    // afterwards. An intent id the order does not hold yet may still be
    // written by the request that created it, so that case is retried.
    const cancelledBeforePayment =
      order.status === OrderStatus.CANCELLED &&
      order.stripePaymentIntentId === intent.id;
    if (
      !cancelledBeforePayment &&
      (order.status !== OrderStatus.PENDING ||
        order.stripePaymentIntentId !== intent.id)
    ) {
      const message = 'Payment Intent order cannot be paid';
      throw order.stripePaymentIntentId === null
        ? missingDataFailure(message)
        : mismatchFailure(message);
    }
    if (intent.currency !== this.stripeCurrency) {
      throw mismatchFailure(
        'Payment Intent currency is not the store currency',
      );
    }
    if (intent.amount_received !== toMinorUnits(order.totalAmount)) {
      throw mismatchFailure('Payment Intent amount is not the order total');
    }
    if (cancelledBeforePayment) {
      // Two events that both pass this check cannot both commit: the second
      // breaks uq_webhook_refund_intent, and its retry is settled here.
      if (await this.hasRecordedRefund(transaction, intent.id)) {
        return {
          orderId: order.id,
          notificationIds: [],
          reason:
            'Payment Intent was already refunded; no second refund was recorded',
        };
      }
      return {
        orderId: order.id,
        notificationIds: [],
        reason:
          'Payment Intent order was already cancelled; the payment is refunded',
        refundPaymentIntentId: intent.id,
      };
    }

    await this.lockStock(transaction, order.items);
    let stock: StockMutation;
    try {
      stock = await this.decrementStock(transaction, order.items);
    } catch (error) {
      if (!(error instanceof FinalPaymentFailure)) throw error;
      return this.cancelForRefund(transaction, order.id, intent.id, error);
    }

    const updated = await transaction.order.updateMany({
      where: {
        id: order.id,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        stripePaymentIntentId: intent.id,
      },
      data: {
        status: OrderStatus.PAID,
        stripePaymentIntentId: intent.id,
        paidAt: new Date(event.created * 1000),
      },
    });
    if (updated.count !== 1) {
      throw temporaryFailure('Payment Intent order changed concurrently');
    }

    await this.reconcileCart(transaction, order.clientId, order.items);
    return {
      orderId: order.id,
      notificationIds: await this.ledger.evaluate(
        transaction,
        stock.transitions,
      ),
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
    const cancelled = await transaction.order.updateMany({
      where: {
        id: orderId,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        stripePaymentIntentId: paymentIntentId,
      },
      data: { status: OrderStatus.CANCELLED, cancelledAt: new Date() },
    });
    if (cancelled.count !== 1) {
      throw temporaryFailure('Payment Intent order changed concurrently');
    }

    return {
      orderId,
      notificationIds: [],
      reason: `${failure.message}; the order was cancelled and the payment is refunded`,
      refundPaymentIntentId: paymentIntentId,
    };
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
    await this.lockStock(transaction, lines);
    // Another event of this payment may have settled it while this one waited
    // for the lock, so both outcomes are read again under it. Without that, a
    // sale of the last units would be refunded by the second event.
    const settled =
      (await this.sessionOrder(transaction, session.id)) ??
      (await this.refundedSession(transaction, session));
    if (settled) return settled;

    let stock: StockMutation;
    try {
      stock = await this.decrementStock(transaction, lines);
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
      !(await this.hasRecordedRefund(transaction, paymentIntentId))
    ) {
      return null;
    }

    return settledWithoutOrder(
      'Checkout Session payment was already refunded; no order was created',
    );
  }

  private async hasRecordedRefund(
    transaction: Prisma.TransactionClient,
    paymentIntentId: string,
  ): Promise<boolean> {
    const refund = await transaction.stripeWebhookEvent.findFirst({
      where: { refundPaymentIntentId: paymentIntentId },
      select: { id: true },
    });

    return refund !== null;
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

  private async lockStock(
    transaction: Prisma.TransactionClient,
    lines: StockLine[],
  ): Promise<void> {
    if (lines.length === 0) {
      throw temporaryFailure('Payment has no order lines');
    }

    await this.ledger.lock(
      transaction,
      lines.map(({ productId }) => productId),
      lines.map(({ skuId }) => skuId),
    );
  }

  // Expects the lines to be locked by lockStock.
  private async decrementStock(
    transaction: Prisma.TransactionClient,
    lines: StockLine[],
  ): Promise<StockMutation> {
    const productIds = lines.map(({ productId }) => productId);
    const inventory = await transaction.productSku.findMany({
      where: { id: { in: lines.map(({ skuId }) => skuId) } },
      select: INVENTORY_SELECT,
    });
    const bySku = new Map(inventory.map((sku) => [sku.id, sku]));

    for (const line of lines) {
      const sku = bySku.get(line.skuId);
      if (!sku || sku.productId !== line.productId) {
        throw temporaryFailure('Payment SKU was not found');
      }
      if (!isOnSale(sku.product)) {
        throw finalFailure('Payment product is not active');
      }
      if (sku.stockQuantity < line.quantity) {
        throw finalFailure(`Insufficient stock for SKU ${line.skuId}`);
      }
    }

    const { transitions } = await this.ledger.measure(
      transaction,
      productIds,
      () =>
        this.ledger.move(
          transaction,
          lines.map(({ skuId, quantity }) => ({ skuId, quantity: -quantity })),
        ),
    );

    return { inventory: bySku, transitions };
  }

  private async reconcileCart(
    transaction: Prisma.TransactionClient,
    clientId: string,
    lines: StockLine[],
  ): Promise<void> {
    const skuIds = [...new Set(lines.map(({ skuId }) => skuId))].sort();
    const ids = Prisma.join(skuIds.map((id) => Prisma.sql`${id}::uuid`));
    const cartItems = await transaction.$queryRaw<LockedCartItem[]>(
      Prisma.sql`
        SELECT ci.id, ci.sku_id AS "skuId", ci.quantity
        FROM cart_items ci
        JOIN carts c ON c.id = ci.cart_id
        WHERE c.client_id = ${clientId}::uuid
          AND ci.sku_id IN (${ids})
        ORDER BY ci.sku_id
        FOR UPDATE OF ci
      `,
    );
    const paid = new Map<string, number>();
    for (const { skuId, quantity } of lines) {
      paid.set(skuId, (paid.get(skuId) ?? 0) + quantity);
    }

    // One statement for the items that keep a quantity and one for those the
    // payment used up, however many lines the order has. A raw UPDATE
    // bypasses Prisma's @updatedAt, so updated_at is set here.
    const reduced: Prisma.Sql[] = [];
    const emptied: string[] = [];
    for (const item of cartItems) {
      const quantity = item.quantity - (paid.get(item.skuId) ?? 0);
      if (quantity > 0) {
        reduced.push(Prisma.sql`(${item.id}::uuid, ${quantity}::int)`);
      } else {
        emptied.push(item.id);
      }
    }

    if (reduced.length > 0) {
      await transaction.$executeRaw(
        Prisma.sql`
          UPDATE cart_items AS ci
          SET quantity = r.quantity, updated_at = now()
          FROM (VALUES ${Prisma.join(reduced)}) AS r(id, quantity)
          WHERE ci.id = r.id
        `,
      );
    }
    if (emptied.length > 0) {
      await transaction.cartItem.deleteMany({
        where: { id: { in: emptied } },
      });
    }
  }
}
