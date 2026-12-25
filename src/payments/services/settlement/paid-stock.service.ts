import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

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

export interface StockMutation {
  inventory: Map<string, InventorySku>;
  transitions: StockTransition[];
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

  // Expects the lines to be locked by lock().
  async take(
    transaction: Prisma.TransactionClient,
    lines: StockLine[],
  ): Promise<StockMutation> {
    const productIds = lines.map(({ productId }) => productId);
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

    const { transitions } = await this.ledger.measure(
      transaction,
      productIds,
      () =>
        this.ledger.move(
          transaction,
          lines.map(({ skuId, quantity }) => ({ skuId, quantity: -quantity })),
        ),
    );

    return { inventory: bySku, transitions };
  }
}
