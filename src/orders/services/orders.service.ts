import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OrderStatus as PrismaOrderStatus,
  PaymentMethod as PrismaPaymentMethod,
  Prisma,
  StockMovementReason,
  UserRole,
} from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import { exceedsMaxAmount, MAX_AMOUNT } from '../../common/money/max-amount';
import { pageSize } from '../../common/pagination/page-size';
import {
  PROBLEM_TYPE,
  ProblemException,
  ValidationProblemException,
} from '../../common/problems';
import { INT4_MAX } from '../../common/validation/int4';
import type { EnvironmentVariables } from '../../config/env.validation';
import { CancellationAlertProducer } from '../../notifications/cancellation-alert/cancellation-alert.producer';
import { StockLedgerService } from '../../notifications/stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import { PaymentRefundProducer } from '../../notifications/payment-refund/payment-refund.producer';
import { OrderRefundService } from '../../payments/services/settlement/order-refund.service';
import { StripeClient } from '../../payments/services/stripe.client';
import { isUniqueViolation } from '../../prisma/prisma-errors';
import { providerErrorLog } from '../../logging/provider-error';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ListMyOrdersQuery,
  ListOrdersQuery,
  OrderStatusFilter,
  OrderStatusUpdate,
  OrderStatusUpdateRequest,
} from '../orders.dto';
import type {
  OrderItemResponse,
  OrderResponse,
  OrderPageResponse,
} from '../types/orders.types';

const ORDER_INCLUDE = {
  items: { orderBy: { id: 'asc' } },
} satisfies Prisma.OrderInclude;

const CART_SNAPSHOT_SELECT = {
  items: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      quantity: true,
      sku: {
        select: {
          id: true,
          productId: true,
          skuCode: true,
          size: true,
          color: true,
          price: true,
          product: { select: { name: true } },
        },
      },
    },
  },
} satisfies Prisma.CartSelect;

type OrderRecord = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;
type OrderItemRecord = OrderRecord['items'][number];

const RESPONSE_STATUS = {
  [PrismaOrderStatus.PENDING]: 'pending',
  [PrismaOrderStatus.PAID]: 'paid',
  [PrismaOrderStatus.PROCESSING]: 'processing',
  [PrismaOrderStatus.SHIPPED]: 'shipped',
  [PrismaOrderStatus.CANCELLED]: 'cancelled',
} as const satisfies Record<PrismaOrderStatus, OrderResponse['status']>;

const PRISMA_STATUS = {
  [OrderStatusFilter.PENDING]: PrismaOrderStatus.PENDING,
  [OrderStatusFilter.PAID]: PrismaOrderStatus.PAID,
  [OrderStatusFilter.PROCESSING]: PrismaOrderStatus.PROCESSING,
  [OrderStatusFilter.SHIPPED]: PrismaOrderStatus.SHIPPED,
  [OrderStatusFilter.CANCELLED]: PrismaOrderStatus.CANCELLED,
} as const satisfies Record<OrderStatusFilter, PrismaOrderStatus>;

// The one status each manager move starts from. A cancellation starts from
// several and may restore stock, so cancel() decides it.
const STATUS_MOVES = {
  [OrderStatusUpdate.PROCESSING]: {
    from: PrismaOrderStatus.PAID,
    to: PrismaOrderStatus.PROCESSING,
  },
  [OrderStatusUpdate.SHIPPED]: {
    from: PrismaOrderStatus.PROCESSING,
    to: PrismaOrderStatus.SHIPPED,
  },
} as const satisfies Record<
  Exclude<OrderStatusUpdate, OrderStatusUpdate.CANCELLED>,
  { from: PrismaOrderStatus; to: PrismaOrderStatus }
>;

const RESPONSE_PAYMENT_METHOD = {
  [PrismaPaymentMethod.PAYMENT_LINK]: 'payment_link',
  [PrismaPaymentMethod.PAYMENT_INTENT]: 'payment_intent',
} as const satisfies Record<
  PrismaPaymentMethod,
  OrderResponse['paymentMethod']
>;

const emptyCartProblem = (): ProblemException =>
  new ProblemException({
    type: PROBLEM_TYPE.EMPTY_CART,
    title: 'Cart is empty',
    status: HttpStatus.CONFLICT,
  });

const pendingOrderProblem = (): ProblemException =>
  new ProblemException({
    type: PROBLEM_TYPE.PENDING_ORDER_EXISTS,
    title: 'Pending order already exists',
    status: HttpStatus.CONFLICT,
  });

// The contract's 409 for this operation names only empty-cart and
// pending-order-exists, and neither is true of a cart too large to order, so
// this is the generic about:blank conflict with a detail rather than a new URN.
const orderTotalProblem = (): ProblemException =>
  new ProblemException({
    type: PROBLEM_TYPE.BLANK,
    title: 'Conflict',
    status: HttpStatus.CONFLICT,
    detail: `The cart total exceeds ${MAX_AMOUNT}, the largest amount an order can hold.`,
  });

// A manager reaches every order, a client only their own. An order outside it
// answers 404, so its existence is not revealed.
const visibleOrderWhere = (user: SessionPrincipal): Prisma.OrderWhereInput =>
  user.role === UserRole.MANAGER ? {} : { clientId: user.id };

// An inclusive range that names only the bounds the query gave, or nothing when
// it gave none.
const inclusiveRange = <Bound>(
  gte: Bound | undefined,
  lte: Bound | undefined,
): { gte?: Bound; lte?: Bound } | undefined =>
  gte === undefined && lte === undefined
    ? undefined
    : {
        ...(gte === undefined ? {} : { gte }),
        ...(lte === undefined ? {} : { lte }),
      };

const historyWhere = (
  { from, to, minPrice, maxPrice, status }: ListMyOrdersQuery,
  clientId: string,
): Prisma.OrderWhereInput => {
  const createdAt = inclusiveRange(
    from === undefined ? undefined : new Date(from),
    to === undefined ? undefined : new Date(to),
  );
  if (createdAt?.gte && createdAt.lte && createdAt.gte > createdAt.lte) {
    throw new ValidationProblemException([
      { field: 'to', message: 'Must not be earlier than from.' },
    ]);
  }

  const totalAmount = inclusiveRange(minPrice, maxPrice);
  if (
    minPrice !== undefined &&
    maxPrice !== undefined &&
    new Prisma.Decimal(minPrice).greaterThan(maxPrice)
  ) {
    throw new ValidationProblemException([
      { field: 'maxPrice', message: 'Must not be less than minPrice.' },
    ]);
  }

  return {
    clientId,
    ...(createdAt ? { createdAt } : {}),
    ...(status === undefined ? {} : { status: PRISMA_STATUS[status] }),
    ...(totalAmount ? { totalAmount } : {}),
  };
};

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: StockLedgerService,
    private readonly notifications: StockNotificationProducer,
    private readonly stripe: StripeClient,
    private readonly orderRefunds: OrderRefundService,
    private readonly refunds: PaymentRefundProducer,
    private readonly cancellationAlerts: CancellationAlertProducer,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async createFromCart(user: SessionPrincipal): Promise<OrderResponse> {
    const order = await this.prisma.$transaction(async (transaction) => {
      const cart = await transaction.cart.findUnique({
        where: { clientId: user.id },
        select: CART_SNAPSHOT_SELECT,
      });

      if (!cart || cart.items.length === 0) throw emptyCartProblem();

      const pending = await transaction.order.findFirst({
        where: { clientId: user.id, status: PrismaOrderStatus.PENDING },
        select: { id: true },
      });

      if (pending) throw pendingOrderProblem();

      const items = cart.items
        .map((item) => {
          const lineTotal = item.sku.price.mul(item.quantity);

          return {
            skuId: item.sku.id,
            productId: item.sku.productId,
            productName: item.sku.product.name,
            skuCode: item.sku.skuCode,
            size: item.sku.size,
            color: item.sku.color,
            unitPrice: item.sku.price,
            quantity: item.quantity,
            lineTotal,
          };
        })
        .sort((left, right) => left.skuId.localeCompare(right.skuId));
      const totalAmount = items.reduce(
        (total, item) => total.add(item.lineTotal),
        new Prisma.Decimal('0.00'),
      );

      // numeric(10,2) cannot store it and PostgreSQL would refuse the insert.
      // Every line is positive, so a line past the bound takes the total too.
      if (exceedsMaxAmount(totalAmount)) throw orderTotalProblem();

      try {
        return await transaction.order.create({
          data: {
            clientId: user.id,
            status: PrismaOrderStatus.PENDING,
            paymentMethod: PrismaPaymentMethod.PAYMENT_INTENT,
            totalAmount,
            items: { create: items },
          },
          include: ORDER_INCLUDE,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw pendingOrderProblem();
        throw error;
      }
    });

    return this.orderResponse(order);
  }

  async get(orderId: string, user: SessionPrincipal): Promise<OrderResponse> {
    const order = await this.prisma.order.findFirst({
      where: {
        id: orderId,
        ...visibleOrderWhere(user),
      },
      include: ORDER_INCLUDE,
    });

    if (!order) throw new NotFoundException();
    return this.orderResponse(order);
  }

  async list(query: ListOrdersQuery): Promise<OrderPageResponse> {
    return this.page(query);
  }

  async listMine(
    query: ListMyOrdersQuery,
    user: SessionPrincipal,
  ): Promise<OrderPageResponse> {
    return this.page(query, historyWhere(query, user.id));
  }

  async updateStatus(
    orderId: string,
    input: OrderStatusUpdateRequest,
    user: SessionPrincipal,
  ): Promise<OrderResponse> {
    this.requireRoleFor(input.status, user.role);

    const result = await this.prisma.$transaction(async (transaction) => {
      // The status decides the branch, so it is read under the row lock. Read
      // unlocked, a webhook payment or a manager move committing meanwhile
      // made the guarded update match nothing, and a cancellation the new
      // status allows answered 409.
      await transaction.$queryRaw(
        Prisma.sql`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`,
      );

      const current = await transaction.order.findFirst({
        where: {
          id: orderId,
          ...visibleOrderWhere(user),
        },
        include: ORDER_INCLUDE,
      });

      if (!current) throw new NotFoundException();

      let notificationIds: string[] = [];
      let refundEventId: string | null = null;
      if (input.status === OrderStatusUpdate.CANCELLED) {
        notificationIds = await this.cancel(transaction, current);
        // In this transaction, so a cancellation and its refund are stored
        // together or not at all.
        if (current.paidAt) {
          refundEventId = await this.orderRefunds.record(
            transaction,
            orderId,
            'The client cancelled the paid order; the payment is refunded',
          );
        }
      } else {
        const { from, to } = STATUS_MOVES[input.status];
        if (current.status !== from) throw new ConflictException();
        await this.changeStatus(transaction, orderId, from, to);
      }

      const order = await transaction.order.findUniqueOrThrow({
        where: { id: orderId },
        include: ORDER_INCLUDE,
      });

      // Only a pending order's intent can still take a payment. One that still
      // lands is refunded by the webhook. The id comes from the row read after
      // the status update, which holds its lock, so an intent claimed while
      // this request ran is not missed.
      const openIntentId =
        input.status === OrderStatusUpdate.CANCELLED &&
        current.status === PrismaOrderStatus.PENDING
          ? order.stripePaymentIntentId
          : null;

      return {
        order,
        notificationIds,
        refundEventId,
        alertManagers: order.cancellationAlertDueAt !== null,
        openIntentId,
      };
    });

    await this.notifications.enqueue(result.notificationIds);
    // After the commit, so Stripe is never called for a cancellation that was
    // undone. The scan sends a refund whose job was not enqueued.
    if (result.refundEventId) {
      await this.refunds.enqueue([result.refundEventId]);
    }
    if (result.alertManagers) await this.cancellationAlerts.enqueue([orderId]);
    if (result.openIntentId) {
      await this.cancelPaymentIntent(orderId, result.openIntentId);
    }
    return this.orderResponse(result.order);
  }

  private async page(
    { limit: requested, offset }: ListOrdersQuery,
    where?: Prisma.OrderWhereInput,
  ): Promise<OrderPageResponse> {
    const limit = pageSize(requested);
    const [orders, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
        include: ORDER_INCLUDE,
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      items: orders.map((order) => this.orderResponse(order)),
      pagination: { limit, offset, total },
    };
  }

  // Runs after commit, so a Stripe outage never holds row locks or undoes the
  // cancellation. If it fails the intent stays open; the webhook refuses to pay
  // a cancelled order and refunds a late payment instead. Only the message is
  // logged: a Stripe error can carry the whole Payment Intent, client_secret
  // included.
  private async cancelPaymentIntent(
    orderId: string,
    paymentIntentId: string,
  ): Promise<void> {
    try {
      await this.stripe.cancelPaymentIntent(paymentIntentId);
    } catch (error) {
      this.logger.error(
        { paymentIntentId, orderId, ...providerErrorLog(error) },
        'Payment Intent of a cancelled order was not cancelled at Stripe',
      );
    }
  }

  private requireRoleFor(status: OrderStatusUpdate, role: UserRole): void {
    const allowed =
      status === OrderStatusUpdate.CANCELLED
        ? role === UserRole.CLIENT
        : role === UserRole.MANAGER;

    if (!allowed) throw new ForbiddenException();
  }

  private async cancel(
    transaction: Prisma.TransactionClient,
    order: OrderRecord,
  ): Promise<string[]> {
    if (order.status === PrismaOrderStatus.PENDING) {
      await this.changeStatus(
        transaction,
        order.id,
        PrismaOrderStatus.PENDING,
        PrismaOrderStatus.CANCELLED,
        { cancelledAt: new Date() },
      );
      return [];
    }

    if (
      order.status !== PrismaOrderStatus.PAID &&
      order.status !== PrismaOrderStatus.PROCESSING
    ) {
      throw new ConflictException();
    }

    const productIds = order.items.map(({ productId }) => productId);
    const { skus } = await this.ledger.lock(
      transaction,
      productIds,
      order.items.map(({ skuId }) => skuId),
    );
    // A manager may set a SKU's stock up to the int column's limit; restoring
    // on top of it would overflow the column and answer a bare 500, leaving
    // the order impossible to cancel. Refuse it as the declared conflict.
    const restored = new Map<string, number>();
    for (const { skuId, quantity } of order.items) {
      restored.set(skuId, (restored.get(skuId) ?? 0) + quantity);
    }
    for (const [skuId, quantity] of restored) {
      if ((skus.get(skuId)?.stockQuantity ?? 0) + quantity > INT4_MAX) {
        throw new ConflictException();
      }
    }

    const cancelledAt = new Date();
    const { transitions } = await this.ledger.measure(
      transaction,
      productIds,
      async () => {
        await this.changeStatus(
          transaction,
          order.id,
          order.status,
          PrismaOrderStatus.CANCELLED,
          {
            cancelledAt,
            // A manager is already preparing it and has to be told to stop.
            ...(order.status === PrismaOrderStatus.PROCESSING
              ? { cancellationAlertDueAt: cancelledAt }
              : {}),
          },
        );
        await this.ledger.move(
          transaction,
          order.items.map(({ skuId, quantity }) => ({ skuId, quantity })),
          { reason: StockMovementReason.CANCELLATION, orderId: order.id },
        );
      },
    );

    return this.ledger.evaluate(transaction, transitions);
  }

  private async changeStatus(
    transaction: Prisma.TransactionClient,
    orderId: string,
    from: PrismaOrderStatus,
    to: PrismaOrderStatus,
    dates: Pick<
      Prisma.OrderUpdateManyMutationInput,
      'cancelledAt' | 'cancellationAlertDueAt'
    > = {},
  ): Promise<void> {
    const result = await transaction.order.updateMany({
      where: { id: orderId, status: from },
      data: { status: to, ...dates },
    });

    if (result.count !== 1) throw new ConflictException();
  }

  private orderResponse(order: OrderRecord): OrderResponse {
    return {
      id: order.id,
      clientId: order.clientId,
      status: RESPONSE_STATUS[order.status],
      paymentMethod: RESPONSE_PAYMENT_METHOD[order.paymentMethod],
      items: order.items.map((item) => this.orderItemResponse(item)),
      totalAmount: order.totalAmount.toFixed(2),
      currency: this.currency,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      paidAt: order.paidAt?.toISOString() ?? null,
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
    };
  }

  private orderItemResponse(item: OrderItemRecord): OrderItemResponse {
    return {
      id: item.id,
      productId: item.productId,
      skuId: item.skuId,
      productName: item.productName,
      skuCode: item.skuCode,
      size: item.size,
      color: item.color,
      unitPrice: item.unitPrice.toFixed(2),
      quantity: item.quantity,
      lineTotal: item.lineTotal.toFixed(2),
    };
  }
}
