import { Injectable } from '@nestjs/common';
import { Prisma, StockMovementReason } from '@prisma/client';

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

// Why the stock moves. A sale and a cancellation name their order, a count the
// manager who made it; chk_stock_movement refuses the wrong pair.
export interface StockCause {
  reason: StockMovementReason;
  orderId?: string;
  changedBy?: string;
}

export interface StockTransition {
  productId: string;
  totalBefore: number;
  totalAfter: number;
}

// The first movement of a SKU, stored with the SKU itself. One created without
// stock has none.
export const initialStock = (
  quantity: number,
  changedBy: string | null = null,
) =>
  quantity === 0
    ? undefined
    : {
        create: {
          reason: StockMovementReason.INITIAL,
          quantity,
          stockAfter: quantity,
          changedBy,
        },
      };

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

  // Every change and its stock_movements row in one statement, so neither is
  // stored without the other. A raw UPDATE bypasses Prisma's @updatedAt, so
  // updated_at is set here. Callers check the limits first: the column's CHECK
  // and int range would otherwise fail the statement.
  async move(
    transaction: Prisma.TransactionClient,
    changes: StockChange[],
    cause: StockCause,
  ): Promise<void> {
    const bySku = new Map<string, number>();
    for (const { skuId, quantity } of changes) {
      bySku.set(skuId, (bySku.get(skuId) ?? 0) + quantity);
    }
    // A count equal to the stock is not a change.
    const moved = [...bySku].filter(([, quantity]) => quantity !== 0);
    if (moved.length === 0) return;

    const values = Prisma.join(
      moved
        .sort(([left], [right]) => left.localeCompare(right))
        .map(
          ([skuId, quantity]) => Prisma.sql`(${skuId}::uuid, ${quantity}::int)`,
        ),
    );
    // now() is when the transaction started, which may be before the change
    // this one waited for. clock_timestamp() runs under the lock, so the rows
    // of a SKU keep the order of its changes.
    await transaction.$executeRaw(
      Prisma.sql`
        WITH changed AS (
          UPDATE product_skus AS s
          SET stock_quantity = s.stock_quantity + c.quantity,
              updated_at = now()
          FROM (VALUES ${values}) AS c(id, quantity)
          WHERE s.id = c.id
          RETURNING s.id, c.quantity, s.stock_quantity
        )
        INSERT INTO stock_movements
          (sku_id, quantity, stock_after, reason, order_id, changed_by, created_at)
        SELECT
          id,
          quantity,
          stock_quantity,
          ${cause.reason}::stock_movement_reason,
          ${cause.orderId ?? null}::uuid,
          ${cause.changedBy ?? null}::uuid,
          clock_timestamp()
        FROM changed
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
