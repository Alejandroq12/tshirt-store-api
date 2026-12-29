import { Injectable } from '@nestjs/common';
import { Prisma, StockMovementReason } from '@prisma/client';

import {
  StockLedgerService,
  type StockTransition,
} from '../../../notifications/stock-cycle/stock-ledger.service';
import { isOnSale } from '../../../products/on-sale';
import { finalFailure, temporaryFailure } from './payment-failures';

const INVENTORY_SELECT = {
  id: true,
  productId: true,
  skuCode: true,
  size: true,
  color: true,
  price: true,
  stockQuantity: true,
  product: {
    select: { name: true, isActive: true, deletedAt: true },
  },
} satisfies Prisma.ProductSkuSelect;

export type InventorySku = Prisma.ProductSkuGetPayload<{
  select: typeof INVENTORY_SELECT;
}>;

export interface StockLine {
  skuId: string;
  productId: string;
  quantity: number;
}

// The stock a payment takes: every line of it, or none.
@Injectable()
export class PaidStockService {
  constructor(private readonly ledger: StockLedgerService) {}

  async lock(
    transaction: Prisma.TransactionClient,
    lines: StockLine[],
  ): Promise<void> {
    if (lines.length === 0) {
      throw temporaryFailure('Payment has no order lines');
    }

    await this.ledger.lock(
      transaction,
      lines.map(({ productId }) => productId),
      lines.map(({ skuId }) => skuId),
    );
  }

  // Expects the lines to be locked by lock(). Refuses the whole payment when
  // one line cannot be served, and changes nothing.
  async check(
    transaction: Prisma.TransactionClient,
    lines: StockLine[],
  ): Promise<Map<string, InventorySku>> {
    const inventory = await transaction.productSku.findMany({
      where: { id: { in: lines.map(({ skuId }) => skuId) } },
      select: INVENTORY_SELECT,
    });
    const bySku = new Map(inventory.map((sku) => [sku.id, sku]));

    for (const line of lines) {
      const sku = bySku.get(line.skuId);
      if (!sku || sku.productId !== line.productId) {
        throw temporaryFailure('Payment SKU was not found');
      }
      if (!isOnSale(sku.product)) {
        throw finalFailure('Payment product is not active');
      }
      if (sku.stockQuantity < line.quantity) {
        throw finalFailure(`Insufficient stock for SKU ${line.skuId}`);
      }
    }

    return bySku;
  }

  // Expects the lines to have passed check() under the same lock.
  async take(
    transaction: Prisma.TransactionClient,
    lines: StockLine[],
    orderId: string,
  ): Promise<StockTransition[]> {
    const { transitions } = await this.ledger.measure(
      transaction,
      lines.map(({ productId }) => productId),
      () =>
        this.ledger.move(
          transaction,
          lines.map(({ skuId, quantity }) => ({ skuId, quantity: -quantity })),
          { reason: StockMovementReason.SALE, orderId },
        ),
    );

    return transitions;
  }
}
