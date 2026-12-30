import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';

import type {
  OrderItemResponse,
  OrderResponse,
  OrderStatusChangeResponse,
} from '../types/orders.types';

export const ORDER_INCLUDE = {
  items: { orderBy: { id: 'asc' } },
  // By status, which PostgreSQL sorts as the enum declares it. paid_at is
  // Stripe's date in whole seconds, so by date a quick payment could come
  // before the order.
  statusChanges: { orderBy: { status: 'asc' } },
} satisfies Prisma.OrderInclude;

export type OrderRecord = Prisma.OrderGetPayload<{
  include: typeof ORDER_INCLUDE;
}>;
type OrderItemRecord = OrderRecord['items'][number];

type StatusChangeRecord = OrderRecord['statusChanges'][number];

const RESPONSE_STATUS = {
  [OrderStatus.PENDING]: 'pending',
  [OrderStatus.PAID]: 'paid',
  [OrderStatus.PROCESSING]: 'processing',
  [OrderStatus.SHIPPED]: 'shipped',
  [OrderStatus.CANCELLED]: 'cancelled',
} as const satisfies Record<OrderStatus, OrderResponse['status']>;

const RESPONSE_PAYMENT_METHOD = {
  [PaymentMethod.PAYMENT_LINK]: 'payment_link',
  [PaymentMethod.PAYMENT_INTENT]: 'payment_intent',
} as const satisfies Record<PaymentMethod, OrderResponse['paymentMethod']>;

const orderItemResponse = (item: OrderItemRecord): OrderItemResponse => ({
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
});

// The side that moved the order. A client sees this too, so the manager's id
// stays out. Only its own client and the managers can move an order.
const changedBySide = (
  changedBy: string | null,
  clientId: string,
): OrderStatusChangeResponse['by'] => {
  if (changedBy === null) return 'system';
  return changedBy === clientId ? 'client' : 'manager';
};

const statusChangeResponse = (
  change: StatusChangeRecord,
  clientId: string,
): OrderStatusChangeResponse => ({
  status: RESPONSE_STATUS[change.status],
  at: change.changedAt.toISOString(),
  by: changedBySide(change.changedBy, clientId),
});

export const orderResponse = (
  order: OrderRecord,
  currency: string,
): OrderResponse => ({
  id: order.id,
  clientId: order.clientId,
  status: RESPONSE_STATUS[order.status],
  paymentMethod: RESPONSE_PAYMENT_METHOD[order.paymentMethod],
  items: order.items.map(orderItemResponse),
  totalAmount: order.totalAmount.toFixed(2),
  currency,
  createdAt: order.createdAt.toISOString(),
  updatedAt: order.updatedAt.toISOString(),
  paidAt: order.paidAt?.toISOString() ?? null,
  cancelledAt: order.cancelledAt?.toISOString() ?? null,
  statusHistory: order.statusChanges.map((change) =>
    statusChangeResponse(change, order.clientId),
  ),
});
