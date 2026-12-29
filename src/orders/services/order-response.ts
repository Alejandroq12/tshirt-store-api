import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';

import type { OrderItemResponse, OrderResponse } from '../types/orders.types';

export const ORDER_INCLUDE = {
  items: { orderBy: { id: 'asc' } },
} satisfies Prisma.OrderInclude;

export type OrderRecord = Prisma.OrderGetPayload<{
  include: typeof ORDER_INCLUDE;
}>;
type OrderItemRecord = OrderRecord['items'][number];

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
});
