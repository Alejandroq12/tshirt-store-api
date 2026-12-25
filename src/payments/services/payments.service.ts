import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OrderStatus,
  type PaymentLink,
  PaymentMethod,
  Prisma,
} from '@prisma/client';
import type Stripe from 'stripe';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import { toMinorUnits } from '../../common/money/minor-units';
import {
  PROBLEM_TYPE,
  type ProblemDetail,
  ProblemException,
} from '../../common/problems';
import type { EnvironmentVariables } from '../../config/env.validation';
import { providerErrorLog } from '../../logging/provider-error';
import { PrismaService } from '../../prisma/prisma.service';
import { isOnSale } from '../../products/on-sale';
import {
  PaymentIntentCreateRequest,
  PaymentLinkCreateRequest,
} from '../payments.dto';
import { StripeClient } from './stripe.client';
import type {
  PaymentLinkResponse,
  PaymentIntentResponse,
} from '../types/payments.types';

const SKU_FOR_LINK_SELECT = {
  id: true,
  skuCode: true,
  size: true,
  color: true,
  price: true,
  product: {
    select: { id: true, name: true, isActive: true, deletedAt: true },
  },
} satisfies Prisma.ProductSkuSelect;

type SkuForLink = Prisma.ProductSkuGetPayload<{
  select: typeof SKU_FOR_LINK_SELECT;
}>;

const ORDER_FOR_INTENT_SELECT = {
  id: true,
  status: true,
  paymentMethod: true,
  totalAmount: true,
  stripePaymentIntentId: true,
  items: {
    orderBy: { id: 'asc' },
    select: {
      skuId: true,
      quantity: true,
      sku: {
        select: {
          stockQuantity: true,
          product: { select: { isActive: true, deletedAt: true } },
        },
      },
    },
  },
} satisfies Prisma.OrderSelect;

type OrderForIntent = Prisma.OrderGetPayload<{
  select: typeof ORDER_FOR_INTENT_SELECT;
}>;

export interface InsufficientStockItem {
  skuId: string;
  requestedQuantity: number;
  availableQuantity: number;
}

interface PaymentIntentConflictDetail extends ProblemDetail {
  items: InsufficientStockItem[];
}

const stockConflict = (items: InsufficientStockItem[]): ProblemException => {
  const problem: PaymentIntentConflictDetail = {
    type: PROBLEM_TYPE.BLANK,
    title: 'Conflict',
    status: 409,
    items,
  };

  return new ProblemException(problem);
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async createLink(
    input: PaymentLinkCreateRequest,
    user: SessionPrincipal,
  ): Promise<PaymentLinkResponse> {
    const sku = await this.prisma.productSku.findUnique({
      where: { id: input.skuId },
      select: SKU_FOR_LINK_SELECT,
    });

    if (!sku) throw new NotFoundException();
    if (!isOnSale(sku.product)) throw new ConflictException();

    const stripeLink = await this.createStripeLink(sku, input.quantity);
    const link = await this.saveLink(stripeLink, {
      skuId: sku.id,
      quantity: input.quantity,
      createdBy: user.id,
    });

    return {
      id: link.id,
      skuId: link.skuId,
      quantity: link.quantity,
      url: link.url,
      createdAt: link.createdAt.toISOString(),
    };
  }

  async createIntent(
    input: PaymentIntentCreateRequest,
    user: SessionPrincipal,
  ): Promise<PaymentIntentResponse> {
    const order = await this.prisma.order.findFirst({
      where: { id: input.orderId, clientId: user.id },
      select: ORDER_FOR_INTENT_SELECT,
    });

    if (!order) throw new NotFoundException();
    this.requirePayable(order);

    const intent = await this.createStripeIntent(order);
    if (!intent.client_secret) throw new BadGatewayException();

    await this.claimOrder(order.id, user.id, intent.id);

    return {
      id: intent.id,
      orderId: order.id,
      clientSecret: intent.client_secret,
      amount: order.totalAmount.toFixed(2),
      currency: this.currency,
    };
  }

  private async createStripeLink(
    sku: SkuForLink,
    quantity: number,
  ): Promise<Stripe.PaymentLink> {
    try {
      return await this.stripe.createPaymentLink({
        line_items: [
          {
            price_data: {
              currency: this.currency.toLowerCase(),
              product_data: { name: sku.product.name },
              unit_amount: toMinorUnits(sku.price),
            },
            quantity,
          },
        ],
        metadata: {
          skuId: sku.id,
          quantity: String(quantity),
        },
        // A delayed method such as ACH or SEPA completes the session unpaid
        // and confirms later through an event the webhook does not handle,
        // so the money would be taken and no order created.
        payment_method_types: ['card'],
      });
    } catch (error) {
      this.logger.warn(
        { skuId: sku.id, ...providerErrorLog(error) },
        'Stripe did not create the Payment Link',
      );
      throw new BadGatewayException();
    }
  }

  private async saveLink(
    stripeLink: Stripe.PaymentLink,
    link: Pick<PaymentLink, 'skuId' | 'quantity' | 'createdBy'>,
  ): Promise<PaymentLink> {
    try {
      return await this.prisma.paymentLink.create({
        data: {
          ...link,
          stripePaymentLinkId: stripeLink.id,
          url: stripeLink.url,
        },
      });
    } catch (error) {
      await this.deactivateUnsavedLink(stripeLink.id);
      throw error;
    }
  }

  private requirePayable(order: OrderForIntent): void {
    if (
      order.status !== OrderStatus.PENDING ||
      order.paymentMethod !== PaymentMethod.PAYMENT_INTENT ||
      order.stripePaymentIntentId !== null
    ) {
      throw new ConflictException();
    }
    if (order.items.some(({ sku }) => !isOnSale(sku.product))) {
      throw new ConflictException();
    }

    const insufficient = order.items
      .filter(({ quantity, sku }) => sku.stockQuantity < quantity)
      .map(({ skuId, quantity, sku }) => ({
        skuId,
        requestedQuantity: quantity,
        availableQuantity: sku.stockQuantity,
      }))
      .sort((left, right) => left.skuId.localeCompare(right.skuId));

    if (insufficient.length > 0) throw stockConflict(insufficient);
  }

  private async createStripeIntent(
    order: OrderForIntent,
  ): Promise<Stripe.PaymentIntent> {
    try {
      return await this.stripe.createPaymentIntent(
        {
          amount: toMinorUnits(order.totalAmount),
          currency: this.currency.toLowerCase(),
          metadata: { orderId: order.id },
          // Stock is read here without locks; the webhook checks it again
          // under locks before it takes any. A delayed method such as ACH
          // would confirm days later, after a cancellation or a sell-out, and
          // the webhook would then have to refund it.
          payment_method_types: ['card'],
        },
        { idempotencyKey: order.id },
      );
    } catch (error) {
      this.logger.warn(
        { orderId: order.id, ...providerErrorLog(error) },
        'Stripe did not create the Payment Intent',
      );
      throw new BadGatewayException();
    }
  }

  private async claimOrder(
    orderId: string,
    clientId: string,
    paymentIntentId: string,
  ): Promise<void> {
    const claimed = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        clientId,
        status: OrderStatus.PENDING,
        stripePaymentIntentId: null,
      },
      data: { stripePaymentIntentId: paymentIntentId },
    });

    if (claimed.count !== 1) {
      await this.releaseUnclaimedIntent(orderId, paymentIntentId);
      throw new ConflictException();
    }
  }

  // The claim fails when the order was cancelled, or already claimed, while
  // Stripe was creating the intent. A cancellation that committed first saw no
  // intent to cancel, so this one would stay open at Stripe with no local row.
  // A concurrent request for the same order gets the same intent back through
  // the idempotency key; that one belongs to the winning claim and is kept.
  private async releaseUnclaimedIntent(
    orderId: string,
    paymentIntentId: string,
  ): Promise<void> {
    const current = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { stripePaymentIntentId: true },
    });
    if (current?.stripePaymentIntentId === paymentIntentId) return;

    try {
      await this.stripe.cancelPaymentIntent(paymentIntentId);
    } catch (error) {
      this.logger.error(
        { orderId, paymentIntentId, ...providerErrorLog(error) },
        'Unclaimed Payment Intent was not cancelled at Stripe',
      );
    }
  }

  // A live link with no local row can still be paid, and the webhook cannot
  // match that Checkout Session to a SKU, so the link is switched off. The
  // insert error is what the caller sees; a failure here is only logged.
  private async deactivateUnsavedLink(
    stripePaymentLinkId: string,
  ): Promise<void> {
    try {
      await this.stripe.setPaymentLinkActive(stripePaymentLinkId, false);
    } catch (error) {
      this.logger.error(
        { stripePaymentLinkId, ...providerErrorLog(error) },
        'Payment Link has no local row and was not deactivated at Stripe',
      );
    }
  }
}
