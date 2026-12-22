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
  UserRole,
} from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import { exceedsMaxAmount, MAX_AMOUNT } from '../../common/money/max-amount';
import {
  PROBLEM_TYPE,
  ProblemException,
  ValidationProblemException,
} from '../../common/problems';
import { INT4_MAX } from '../../common/validation/int4';
import type { EnvironmentVariables } from '../../config/env.validation';
import { StockCycleService } from '../../notifications/stock-cycle/stock-cycle.service';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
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

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stockCycle: StockCycleService,
    private readonly notifications: StockNotificationProducer,
    private readonly stripe: StripeClient,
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
        ...(user.role === UserRole.MANAGER ? {} : { clientId: user.id }),
      },
      include: ORDER_INCLUDE,
    });

    if (!order) throw new NotFoundException();
    return this.orderResponse(order);
  }

  async list(query: ListOrdersQuery): Promise<OrderPageResponse> {
    const [orders, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.offset,
        take: query.limit,
        include: ORDER_INCLUDE,
      }),
      this.prisma.order.count(),
    ]);

    return {
      items: orders.map((order) => this.orderResponse(order)),
      pagination: { limit: query.limit, offset: query.offset, total },
    };
  }

  async listMine(
    query: ListMyOrdersQuery,
    user: SessionPrincipal,
  ): Promise<OrderPageResponse> {
    const from = query.from === undefined ? undefined : new Date(query.from);
    const to = query.to === undefined ? undefined : new Date(query.to);

    if (from && to && from > to) {
      throw new ValidationProblemException([
        { field: 'to', message: 'Must not be earlier than from.' },
      ]);
    }
    if (
      query.minPrice !== undefined &&
      query.maxPrice !== undefined &&
      new Prisma.Decimal(query.minPrice).greaterThan(query.maxPrice)
    ) {
      throw new ValidationProblemException([
        { field: 'maxPrice', message: 'Must not be less than minPrice.' },
      ]);
    }

    const where: Prisma.OrderWhereInput = {
      clientId: user.id,
      ...(from || to
        ? {
            createdAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lte: to } : {}),
            },
          }
        : {}),
      ...(query.status === undefined
        ? {}
        : { status: PRISMA_STATUS[query.status] }),
      ...(query.minPrice !== undefined || query.maxPrice !== undefined
        ? {
            totalAmount: {
              ...(query.minPrice === undefined ? {} : { gte: query.minPrice }),
              ...(query.maxPrice === undefined ? {} : { lte: query.maxPrice }),
            },
          }
        : {}),
    };

    const [orders, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.offset,
        take: query.limit,
        include: ORDER_INCLUDE,
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      items: orders.map((order) => this.orderResponse(order)),
      pagination: { limit: query.limit, offset: query.offset, total },
    };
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
          ...(user.role === UserRole.MANAGER ? {} : { clientId: user.id }),
        },
        include: ORDER_INCLUDE,
      });

      if (!current) throw new NotFoundException();

      let notificationIds: string[] = [];

      if (input.status === OrderStatusUpdate.PROCESSING) {
        if (current.status !== PrismaOrderStatus.PAID) {
          throw new ConflictException();
        }
        await this.changeStatus(
          transaction,
          orderId,
          PrismaOrderStatus.PAID,
          PrismaOrderStatus.PROCESSING,
        );
      } else if (input.status === OrderStatusUpdate.SHIPPED) {
        if (current.status !== PrismaOrderStatus.PROCESSING) {
          throw new ConflictException();
        }
        await this.changeStatus(
          transaction,
          orderId,
          PrismaOrderStatus.PROCESSING,
          PrismaOrderStatus.SHIPPED,
        );
      } else {
        notificationIds = await this.cancel(transaction, current);
      }

      const order = await transaction.order.findUniqueOrThrow({
        where: { id: orderId },
        include: ORDER_INCLUDE,
      });

      // Only a pending order's intent can still take a payment; a paid one is
      // refunded by hand. A payment that still lands is refunded by the
      // webhook. The id comes from the row read after the status
      // update, which holds its lock, so an intent claimed while this request
      // ran is not missed.
      const openIntentId =
        input.status === OrderStatusUpdate.CANCELLED &&
        current.status === PrismaOrderStatus.PENDING
          ? order.stripePaymentIntentId
          : null;

      return { order, notificationIds, openIntentId };
    });

    await this.notifications.enqueue(result.notificationIds);
    if (result.openIntentId) {
      await this.cancelPaymentIntent(orderId, result.openIntentId);
    }
    return this.orderResponse(result.order);
  }

  // Runs after commit, so a Stripe outage never holds row locks or undoes the
  // cancellation. If it fails the intent stays open; the webhook refuses to pay
  // a cancelled order and refunds a late payment instead. Only the message is logged: a Stripe error can carry the
  // whole Payment Intent, client_secret included.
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
        new Date(),
      );
      return [];
    }

    if (
      order.status !== PrismaOrderStatus.PAID &&
      order.status !== PrismaOrderStatus.PROCESSING
    ) {
      throw new ConflictException();
    }

    const stock = await this.lockStockRows(transaction, order.items);
    // A manager may set a SKU's stock up to the int column's limit; restoring
    // on top of it would overflow the column and answer a bare 500, leaving
    // the order impossible to cancel. Refuse it as the declared conflict.
    const restored = new Map<string, number>();
    for (const { skuId, quantity } of order.items) {
      restored.set(skuId, (restored.get(skuId) ?? 0) + quantity);
    }
    for (const [skuId, quantity] of restored) {
      if ((stock.get(skuId) ?? 0) + quantity > INT4_MAX) {
        throw new ConflictException();
      }
    }
    const productIds = [
      ...new Set(order.items.map(({ productId }) => productId)),
    ].sort();
    const totalsBefore = new Map<string, number>();
    for (const productId of productIds) {
      totalsBefore.set(
        productId,
        await this.stockCycle.totalStock(transaction, productId),
      );
    }

    await this.changeStatus(
      transaction,
      order.id,
      order.status,
      PrismaOrderStatus.CANCELLED,
      new Date(),
    );

    for (const item of [...order.items].sort((left, right) =>
      left.skuId.localeCompare(right.skuId),
    )) {
      await transaction.productSku.update({
        where: { id: item.skuId },
        data: { stockQuantity: { increment: item.quantity } },
        select: { id: true },
      });
    }

    const notificationIds: string[] = [];
    for (const productId of productIds) {
      const totalAfter = await this.stockCycle.totalStock(
        transaction,
        productId,
      );
      notificationIds.push(
        ...(await this.stockCycle.evaluate(
          transaction,
          productId,
          totalsBefore.get(productId)!,
          totalAfter,
        )),
      );
    }

    return notificationIds;
  }

  private async changeStatus(
    transaction: Prisma.TransactionClient,
    orderId: string,
    from: PrismaOrderStatus,
    to: PrismaOrderStatus,
    cancelledAt?: Date,
  ): Promise<void> {
    const result = await transaction.order.updateMany({
      where: { id: orderId, status: from },
      data: { status: to, ...(cancelledAt ? { cancelledAt } : {}) },
    });

    if (result.count !== 1) throw new ConflictException();
  }

  private async lockStockRows(
    transaction: Prisma.TransactionClient,
    items: OrderItemRecord[],
  ): Promise<Map<string, number>> {
    const productIds = [
      ...new Set(items.map(({ productId }) => productId)),
    ].sort();
    const skuIds = [...new Set(items.map(({ skuId }) => skuId))].sort();

    if (productIds.length > 0) {
      const ids = Prisma.join(productIds.map((id) => Prisma.sql`${id}::uuid`));
      await transaction.$queryRaw(
        Prisma.sql`SELECT id FROM products WHERE id IN (${ids}) ORDER BY id FOR UPDATE`,
      );
    }
    if (skuIds.length === 0) return new Map();

    const ids = Prisma.join(skuIds.map((id) => Prisma.sql`${id}::uuid`));
    const skus = await transaction.$queryRaw<
      { id: string; stock_quantity: number }[]
    >(
      Prisma.sql`SELECT id, stock_quantity FROM product_skus WHERE id IN (${ids}) ORDER BY id FOR UPDATE`,
    );
    return new Map(skus.map((sku) => [sku.id, sku.stock_quantity]));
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
