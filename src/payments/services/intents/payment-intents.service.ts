import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';
import type Stripe from 'stripe';

import type { SessionPrincipal } from '../../../auth/types/session-principal';
import { toMinorUnits } from '../../../common/money/minor-units';
import {
  PROBLEM_TYPE,
  type ProblemDetail,
  ProblemException,
} from '../../../common/problems';
import type { EnvironmentVariables } from '../../../config/env.validation';
import { providerErrorLog } from '../../../logging/provider-error';
import { PrismaService } from '../../../prisma/prisma.service';
import { isOnSale } from '../../../products/on-sale';
import { PaymentIntentCreateRequest } from '../../payments.dto';
import type { PaymentIntentResponse } from '../../types/payments.types';
import { amountNotChargeable } from '../amount-not-chargeable';
import { isAmountRefused, StripeClient } from '../stripe.client';
import { paymentIntentState } from './payment-intent-state';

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

// The order is still pending because its webhook has not arrived, so the client
// is told to wait for it instead of paying again.
const paymentInProgress = (): ProblemException =>
  new ProblemException({
    type: PROBLEM_TYPE.PAYMENT_IN_PROGRESS,
    title: 'Payment already in progress',
    status: 409,
  });

// created is false for an intent the order already had.
export interface PaymentIntentResult {
  intent: PaymentIntentResponse;
  created: boolean;
}

@Injectable()
export class PaymentIntentsService {
  private readonly logger = new Logger(PaymentIntentsService.name);
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async create(
    input: PaymentIntentCreateRequest,
    user: SessionPrincipal,
  ): Promise<PaymentIntentResult> {
    const order = await this.prisma.order.findFirst({
      where: { id: input.orderId, clientId: user.id },
      select: ORDER_FOR_INTENT_SELECT,
    });

    if (!order) throw new NotFoundException();
    this.requirePayable(order);

    if (order.stripePaymentIntentId !== null) {
      return this.resume(order, user.id, order.stripePaymentIntentId);
    }

    return this.open(order, user.id, null);
  }

  // cancelledIntentId is the intent the new one takes the place of, if any.
  private async open(
    order: OrderForIntent,
    clientId: string,
    cancelledIntentId: string | null,
  ): Promise<PaymentIntentResult> {
    const intent = await this.createStripeIntent(order, cancelledIntentId);
    const response = this.intentResponse(order, intent);
    const created = await this.claimOrder(
      order.id,
      clientId,
      intent.id,
      cancelledIntentId,
    );

    return { intent: response, created };
  }

  // A client that lost the first answer, for example after a page reload, has no
  // other way to get the secret it needs to pay.
  private async resume(
    order: OrderForIntent,
    clientId: string,
    paymentIntentId: string,
  ): Promise<PaymentIntentResult> {
    const intent = await this.retrieveStripeIntent(order.id, paymentIntentId);
    switch (paymentIntentState(intent.status)) {
      case 'open':
        return { intent: this.intentResponse(order, intent), created: false };
      case 'taken':
        throw paymentInProgress();
      // Stripe cancels an intent after too many failed attempts to pay it. The
      // order is still pending, so it gets another one.
      case 'cancelled':
        return this.open(order, clientId, paymentIntentId);
    }
  }

  private intentResponse(
    order: OrderForIntent,
    intent: Stripe.PaymentIntent,
  ): PaymentIntentResponse {
    if (!intent.client_secret) throw new BadGatewayException();

    return {
      id: intent.id,
      orderId: order.id,
      clientSecret: intent.client_secret,
      amount: order.totalAmount.toFixed(2),
      currency: this.currency,
    };
  }

  private requirePayable(order: OrderForIntent): void {
    if (
      order.status !== OrderStatus.PENDING ||
      order.paymentMethod !== PaymentMethod.PAYMENT_INTENT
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
    cancelledIntentId: string | null,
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
        // Under the key of the cancelled intent Stripe would return that one.
        {
          idempotencyKey: cancelledIntentId
            ? `${order.id}-${cancelledIntentId}`
            : order.id,
        },
      );
    } catch (error) {
      if (isAmountRefused(error)) throw amountNotChargeable();
      this.logger.warn(
        { orderId: order.id, ...providerErrorLog(error) },
        'Stripe did not create the Payment Intent',
      );
      throw new BadGatewayException();
    }
  }

  private async retrieveStripeIntent(
    orderId: string,
    paymentIntentId: string,
  ): Promise<Stripe.PaymentIntent> {
    try {
      return await this.stripe.retrievePaymentIntent(paymentIntentId);
    } catch (error) {
      this.logger.warn(
        { orderId, paymentIntentId, ...providerErrorLog(error) },
        'Stripe did not return the Payment Intent',
      );
      throw new BadGatewayException();
    }
  }

  // Whether this request is the one that gave the order its intent. Requests at
  // the same time get one intent from Stripe, through the idempotency key, so
  // the ones that arrive second return it too.
  private async claimOrder(
    orderId: string,
    clientId: string,
    paymentIntentId: string,
    cancelledIntentId: string | null,
  ): Promise<boolean> {
    const claimed = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        clientId,
        status: OrderStatus.PENDING,
        stripePaymentIntentId: cancelledIntentId,
      },
      data: { stripePaymentIntentId: paymentIntentId },
    });
    if (claimed.count === 1) return true;

    const current = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true, stripePaymentIntentId: true },
    });
    if (current?.stripePaymentIntentId !== paymentIntentId) {
      await this.cancelUnclaimedIntent(orderId, paymentIntentId);
      throw new ConflictException();
    }
    if (current.status !== OrderStatus.PENDING) throw new ConflictException();

    return false;
  }

  // The order was cancelled, or given another intent, while Stripe was creating
  // this one. A cancellation that committed first saw no intent to cancel, so
  // this one would stay open at Stripe with no local row.
  private async cancelUnclaimedIntent(
    orderId: string,
    paymentIntentId: string,
  ): Promise<void> {
    try {
      await this.stripe.cancelPaymentIntent(paymentIntentId);
    } catch (error) {
      this.logger.error(
        { orderId, paymentIntentId, ...providerErrorLog(error) },
        'Unclaimed Payment Intent was not cancelled at Stripe',
      );
    }
  }
}
