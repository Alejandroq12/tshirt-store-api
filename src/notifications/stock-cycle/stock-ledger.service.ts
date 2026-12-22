import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { StockCycleService } from './stock-cycle.service';

export interface LockedSku {
  id: string;
  productId: string;
  stockQuantity: number;
}

export interface LockedStock {
  productIds: Set<string>;
  skus: Map<string, LockedSku>;
}

// A signed change: negative takes units, positive returns them.
export interface StockChange {
  skuId: string;
  quantity: number;
}

export interface StockTransition {
  productId: string;
  totalBefore: number;
  totalAfter: number;
}

const sortedUnique = (ids: Iterable<string>): string[] =>
  [...new Set(ids)].sort();

const uuidList = (ids: string[]): Prisma.Sql =>
  Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));

// The one place stock moves: payment, cancellation and SKU writes all lock,
// measure, change and evaluate through it (implementation notes, rules 3 and
// 4), so the rule cannot drift between copies.
@Injectable()
export class StockLedgerService {
  constructor(private readonly stockCycle: StockCycleService) {}

  // Products first, then SKUs, each by ascending id: the order every stock
  // writer takes, so two writers never wait on each other in a cycle.
  async lock(
    transaction: Prisma.TransactionClient,
    productIds: Iterable<string>,
    skuIds: Iterable<string> = [],
  ): Promise<LockedStock> {
    const products = sortedUnique(productIds);
    const skus = sortedUnique(skuIds);

    const lockedProducts =
      products.length === 0
        ? []
        : await transaction.$queryRaw<{ id: string }[]>(
            Prisma.sql`SELECT id FROM products WHERE id IN (${uuidList(products)}) ORDER BY id FOR UPDATE`,
          );
    const lockedSkus =
      skus.length === 0
        ? []
        : await transaction.$queryRaw<LockedSku[]>(
            Prisma.sql`SELECT id, product_id AS "productId", stock_quantity AS "stockQuantity" FROM product_skus WHERE id IN (${uuidList(skus)}) ORDER BY id FOR UPDATE`,
          );

    return {
      productIds: new Set(lockedProducts.map(({ id }) => id)),
      skus: new Map(lockedSkus.map((sku) => [sku.id, sku])),
    };
  }

  // Total stock per product in one grouped query, a product without SKUs
  // counting as zero. SUM over int is bigint, which $queryRaw returns as a
  // BigInt.
  async totals(
    transaction: Prisma.TransactionClient,
    productIds: Iterable<string>,
  ): Promise<Map<string, number>> {
    const products = sortedUnique(productIds);
    const totals = new Map(products.map((id) => [id, 0]));
    if (products.length === 0) return totals;

    const rows = await transaction.$queryRaw<
      { productId: string; total: bigint }[]
    >(
      Prisma.sql`
        SELECT product_id AS "productId", SUM(stock_quantity)::bigint AS total
        FROM product_skus
        WHERE product_id IN (${uuidList(products)})
        GROUP BY product_id
      `,
    );
    for (const { productId, total } of rows) {
      totals.set(productId, Number(total));
    }

    return totals;
  }

  // Every change in one statement. A raw UPDATE bypasses Prisma's @updatedAt,
  // so updated_at is set here. Callers check the limits first: the column's
  // CHECK and int range would otherwise fail the statement.
  async move(
    transaction: Prisma.TransactionClient,
    changes: StockChange[],
  ): Promise<void> {
    const bySku = new Map<string, number>();
    for (const { skuId, quantity } of changes) {
      bySku.set(skuId, (bySku.get(skuId) ?? 0) + quantity);
    }
    if (bySku.size === 0) return;

    const values = Prisma.join(
      [...bySku]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(
          ([skuId, quantity]) => Prisma.sql`(${skuId}::uuid, ${quantity}::int)`,
        ),
    );
    await transaction.$executeRaw(
      Prisma.sql`
        UPDATE product_skus AS s
        SET stock_quantity = s.stock_quantity + c.quantity,
            updated_at = now()
        FROM (VALUES ${values}) AS c(id, quantity)
        WHERE s.id = c.id
      `,
    );
  }

  // Reads each product's total before and after the change, so the low-stock
  // cycle can be evaluated once the caller's own writes are in place.
  async measure<T>(
    transaction: Prisma.TransactionClient,
    productIds: Iterable<string>,
    change: () => Promise<T>,
  ): Promise<{ result: T; transitions: StockTransition[] }> {
    const products = sortedUnique(productIds);
    const before = await this.totals(transaction, products);
    const result = await change();
    const after = await this.totals(transaction, products);

    return {
      result,
      transitions: products.map((productId) => ({
        productId,
        totalBefore: before.get(productId) ?? 0,
        totalAfter: after.get(productId) ?? 0,
      })),
    };
  }

  // Runs after the caller's order writes: the audience query excludes
  // clients whose paid order is already stored.
  async evaluate(
    transaction: Prisma.TransactionClient,
    transitions: StockTransition[],
  ): Promise<string[]> {
    const notificationIds: string[] = [];
    for (const { productId, totalBefore, totalAfter } of transitions) {
      notificationIds.push(
        ...(await this.stockCycle.evaluate(
          transaction,
          productId,
          totalBefore,
          totalAfter,
        )),
      );
    }

    return notificationIds;
  }
}
