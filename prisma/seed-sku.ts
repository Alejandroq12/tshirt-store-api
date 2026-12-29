import type { PrismaClient } from '@prisma/client';

import { StockCycleService } from '../src/notifications/stock-cycle/stock-cycle.service';
import {
  initialStock,
  StockLedgerService,
} from '../src/notifications/stock-cycle/stock-ledger.service';
import type { SeedSku } from './catalog';

const ledger = new StockLedgerService(new StockCycleService());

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
    await ledger.lock(transaction, [productId]);

    // An existing SKU keeps its live price and stock: overwriting them would
    // undo sales and price changes.
    const existing = await transaction.productSku.findUnique({
      where: { skuCode: sku.skuCode },
      select: { id: true },
    });
    if (existing) return 'kept';

    const { transitions } = await ledger.measure(transaction, [productId], () =>
      transaction.productSku.create({
        data: {
          productId,
          ...sku,
          stockMovements: initialStock(sku.stockQuantity),
        },
        select: { id: true },
      }),
    );
    // Stock only rises here, so the evaluation can raise the cycle but never
    // creates a notification.
    await ledger.evaluate(transaction, transitions);

    return 'created';
  });
}
