import { Prisma, type PrismaClient } from '@prisma/client';

import { StockCycleService } from '../src/notifications/stock-cycle/stock-cycle.service';
import type { SeedSku } from './catalog';

const stockCycle = new StockCycleService();

// A SKU added to a product that already exists raises its total stock, so it
// takes the product lock and evaluates the low-stock cycle as POST /skus does.
// Without that, a product at 3 or less that the seed restocks keeps its cycle,
// and its next drop warns no one: every liker already has a row for it.
export async function seedSku(
  prisma: PrismaClient,
  productId: string,
  sku: SeedSku,
): Promise<'created' | 'kept'> {
  return prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw(
      Prisma.sql`SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE`,
    );

    // An existing SKU keeps its live price and stock: overwriting them would
    // undo sales and price changes.
    const existing = await transaction.productSku.findUnique({
      where: { skuCode: sku.skuCode },
      select: { id: true },
    });
    if (existing) return 'kept';

    const totalBefore = await stockCycle.totalStock(transaction, productId);
    await transaction.productSku.create({
      data: { productId, ...sku },
      select: { id: true },
    });
    const totalAfter = await stockCycle.totalStock(transaction, productId);
    // Stock only rises here, so the evaluation can raise the cycle but never
    // creates a notification.
    await stockCycle.evaluate(transaction, productId, totalBefore, totalAfter);

    return 'created';
  });
}
