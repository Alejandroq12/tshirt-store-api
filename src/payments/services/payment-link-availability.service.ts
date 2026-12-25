import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { isOnSale } from '../../products/on-sale';

export interface PaymentLinkAvailability {
  quantity: number;
  sku: {
    stockQuantity: number;
    product: { isActive: boolean; deletedAt: Date | null };
  };
}

// The contract's createSku: "A SKU is purchasable while its product is active
// and stock is available." A link sells a fixed quantity, so its SKU must
// cover all of it. outOfSyncPage states the same rule in SQL.
export const isPaymentLinkLive = ({
  quantity,
  sku,
}: PaymentLinkAvailability): boolean =>
  isOnSale(sku.product) && sku.stockQuantity >= quantity;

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
          product.is_active
          AND product.deleted_at IS NULL
          AND sku.stock_quantity >= link.quantity
        )
        ${after === null ? Prisma.empty : Prisma.sql`AND link.id > ${after}::uuid`}
        ORDER BY link.id
        LIMIT ${limit}
        FOR UPDATE OF link SKIP LOCKED
      `,
    );
  }
}
