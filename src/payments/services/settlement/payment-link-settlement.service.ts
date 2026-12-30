import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma, UserRole } from '@prisma/client';
import type Stripe from 'stripe';

import {
  fromMinorUnits,
  toMinorUnits,
} from '../../../common/money/minor-units';
import type { EnvironmentVariables } from '../../../config/env.validation';
import { StockLedgerService } from '../../../notifications/stock-cycle/stock-ledger.service';
import { recordStatusChange } from '../../../orders/order-status-change';
import { referencedId } from './event-payment';
import { type InventorySku, PaidStockService } from './paid-stock.service';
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

const PAYMENT_LINK_SELECT = {
  id: true,
  skuId: true,
  quantity: true,
  unitPrice: true,
  sku: { select: { productId: true } },
} satisfies Prisma.PaymentLinkSelect;

type SoldLink = Prisma.PaymentLinkGetPayload<{
  select: typeof PAYMENT_LINK_SELECT;
}>;

interface LinkSale {
  link: SoldLink;
  clientId: string;
  chargedCents: number;
  paidAt: Date;
}

// Settles a checkout.session.completed event inside the webhook's transaction.
@Injectable()
export class PaymentLinkSettlementService {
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
    event: Stripe.CheckoutSessionCompletedEvent,
  ): Promise<ProcessedPayment> {
    const session = event.data.object;
    const stripePaymentLinkId = referencedId(session.payment_link);

    // This API creates Checkout Sessions only through Payment Links. A session
    // from any other integration on the account can never match, and leaving
    // it pending would retry it forever.
    if (!stripePaymentLinkId) {
      return settledWithoutOrder(
        'Checkout Session did not come from a Payment Link; no business action was applied',
      );
    }

    const { email, chargedCents } = this.requirePaidSession(session);

    const ordered = await this.sessionOrder(transaction, session.id);
    if (ordered) return ordered;

    const { link, clientId } = await this.matchLocally(
      transaction,
      stripePaymentLinkId,
      email,
    );
    // Checked before the stock, so a charge a person must review is never
    // refunded on its own.
    this.requireLinkTotal(link, chargedCents);

    return this.sell(transaction, session, {
      link,
      clientId,
      chargedCents,
      paidAt: new Date(event.created * 1000),
    });
  }

  private requirePaidSession(session: Stripe.Checkout.Session): {
    email: string;
    chargedCents: number;
  } {
    const email = session.customer_details?.email ?? session.customer_email;
    const chargedCents = session.amount_total;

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

    return { email, chargedCents };
  }

  // Compared with the price of the link, which is what the buyer saw, and not
  // with the SKU's price now. A link made before prices were stored has none.
  private requireLinkTotal(
    { quantity, unitPrice }: SoldLink,
    chargedCents: number,
  ): void {
    if (chargedCents % quantity !== 0) {
      throw mismatchFailure('Checkout Session total is not a whole unit price');
    }
    if (
      unitPrice !== null &&
      chargedCents !== toMinorUnits(unitPrice) * quantity
    ) {
      throw mismatchFailure(
        'Checkout Session total is not the total of the Payment Link',
      );
    }
  }

  private async matchLocally(
    transaction: Prisma.TransactionClient,
    stripePaymentLinkId: string,
    email: string,
  ): Promise<Pick<LinkSale, 'link' | 'clientId'>> {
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

    return { link, clientId: client.id };
  }

  private async sell(
    transaction: Prisma.TransactionClient,
    session: Stripe.Checkout.Session,
    sale: LinkSale,
  ): Promise<ProcessedPayment> {
    const { skuId, quantity, sku: linked } = sale.link;
    const lines = [{ skuId, productId: linked.productId, quantity }];

    await this.paidStock.lock(transaction, lines);
    // Another event of this payment may have settled it while this one waited
    // for the lock, so both outcomes are read again under it. Without that, a
    // sale of the last units would be refunded by the second event.
    const settled =
      (await this.sessionOrder(transaction, session.id)) ??
      (await this.refundedSession(transaction, session));
    if (settled) return settled;

    let inventory: Map<string, InventorySku>;
    try {
      inventory = await this.paidStock.check(transaction, lines);
    } catch (error) {
      if (!(error instanceof FinalPaymentFailure)) throw error;
      return this.settleForRefund(session, error);
    }
    const sku = inventory.get(skuId);
    if (!sku) throw temporaryFailure('Payment Link SKU was not found');

    // The movement of the stock names the order, so the order comes first.
    const orderId = await this.createOrder(transaction, session.id, sale, sku);
    await recordStatusChange(transaction, {
      orderId,
      status: OrderStatus.PAID,
      changedBy: null,
      changedAt: sale.paidAt,
    });
    const transitions = await this.paidStock.take(transaction, lines, orderId);

    return {
      orderId,
      notificationIds: await this.ledger.evaluate(transaction, transitions),
    };
  }

  private async createOrder(
    transaction: Prisma.TransactionClient,
    stripeCheckoutSessionId: string,
    { link, clientId, chargedCents, paidAt }: LinkSale,
    sku: InventorySku,
  ): Promise<string> {
    const totalAmount = fromMinorUnits(chargedCents);
    const unitPrice = fromMinorUnits(chargedCents / link.quantity);

    const order = await transaction.order.create({
      data: {
        clientId,
        status: OrderStatus.PAID,
        paymentMethod: PaymentMethod.PAYMENT_LINK,
        totalAmount,
        paymentLinkId: link.id,
        stripeCheckoutSessionId,
        paidAt,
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

    return order.id;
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
  private settleForRefund(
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
