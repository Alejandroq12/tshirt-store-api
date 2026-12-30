import type { OrderStatus, OrderStatusChange, Prisma } from '@prisma/client';

export interface StatusChange {
  orderId: string;
  status: OrderStatus;
  // The client or the manager who moved the order; null when a webhook did.
  changedBy: string | null;
  changedAt: Date;
}

// The one place the history of an order is written. It runs in the transaction
// that stores the status, so neither exists without the other. A status the
// order already reached breaks the key and undoes the transaction.
export const recordStatusChange = (
  transaction: Prisma.TransactionClient,
  { orderId, status, changedBy, changedAt }: StatusChange,
): Promise<OrderStatusChange> =>
  transaction.orderStatusChange.create({
    data: { orderId, status, changedBy, changedAt },
  });
