import type { PaymentLink } from '@prisma/client';

import type { PaymentLinkResponse } from '../../types/payments.types';

export const paymentLinkResponse = (
  link: PaymentLink,
  currency: string,
): PaymentLinkResponse => ({
  id: link.id,
  skuId: link.skuId,
  quantity: link.quantity,
  unitPrice: link.unitPrice?.toFixed(2) ?? null,
  currency,
  url: link.url,
  active: link.stripeActive,
  disabledAt: link.disabledAt?.toISOString() ?? null,
  createdAt: link.createdAt.toISOString(),
});
