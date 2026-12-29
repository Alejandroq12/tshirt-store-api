import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { isOnSale } from '../../products/on-sale';

export const PAYMENT_LINK_AVAILABILITY_SELECT = {
  quantity: true,
  unitPrice: true,
  disabledAt: true,
  sku: {
    select: {
      price: true,
      stockQuantity: true,
      product: { select: { isActive: true, deletedAt: true } },
    },
  },
} satisfies Prisma.PaymentLinkSelect;

export type PaymentLinkAvailability = Prisma.PaymentLinkGetPayload<{
  select: typeof PAYMENT_LINK_AVAILABILITY_SELECT;
}>;

// The contract's createSku: "A SKU is purchasable while its product is active
// and stock is available." A link sells a fixed quantity at a fixed price, so
// its SKU must cover all of it and still cost the same. A link with no stored
// price has nothing to compare. One a manager switched off stays off.
// outOfSyncPage states the same rule in SQL.
export const isPaymentLinkLive = ({
  quantity,
  unitPrice,
  disabledAt,
  sku,
}: PaymentLinkAvailability): boolean =>
  disabledAt === null &&
  isOnSale(sku.product) &&
  sku.stockQuantity >= quantity &&
  (unitPrice === null || unitPrice.equals(sku.price));

interface LinkRow {
  id: string;
}

@Injectable()
export class PaymentLinkAvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One keyset page of the links whose stored Stripe state differs from the
   * rule. SKIP LOCKED matches the other reconciliation scans, so a link a
   * concurrent scan holds is left to it.
   */
  outOfSyncPage(after: string | null, limit: number): Promise<LinkRow[]> {
    return this.prisma.$queryRaw<LinkRow[]>(
      Prisma.sql`
        SELECT link.id
        FROM payment_links link
        JOIN product_skus sku ON sku.id = link.sku_id
        JOIN products product ON product.id = sku.product_id
        WHERE link.stripe_active <> (
          link.disabled_at IS NULL
          AND product.is_active
          AND product.deleted_at IS NULL
          AND sku.stock_quantity >= link.quantity
          AND (link.unit_price IS NULL OR link.unit_price = sku.price)
        )
        ${after === null ? Prisma.empty : Prisma.sql`AND link.id > ${after}::uuid`}
        ORDER BY link.id
        LIMIT ${limit}
        FOR UPDATE OF link SKIP LOCKED
      `,
    );
  }
}
