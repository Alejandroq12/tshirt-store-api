import type { Prisma } from '@prisma/client';

export interface ProcessedPayment {
  orderId: string | null;
  notificationIds: string[];
  reason?: string;
  // Set when the payment can never become an order and Stripe must refund it.
  refundPaymentIntentId?: string;
}

export const settledWithoutOrder = (reason: string): ProcessedPayment => ({
  orderId: null,
  notificationIds: [],
  reason,
});

export const hasRecordedRefund = async (
  transaction: Prisma.TransactionClient,
  paymentIntentId: string,
): Promise<boolean> => {
  const refund = await transaction.stripeWebhookEvent.findFirst({
    where: { refundPaymentIntentId: paymentIntentId },
    select: { id: true },
  });

  return refund !== null;
};
