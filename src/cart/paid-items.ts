import { Prisma } from '@prisma/client';

interface PaidLine {
  skuId: string;
  quantity: number;
}

interface LockedCartItem {
  id: string;
  skuId: string;
  quantity: number;
}

// Takes from the client's cart what an order just paid for. Units added to the
// cart after the order was created stay in it.
export const takePaidItems = async (
  transaction: Prisma.TransactionClient,
  clientId: string,
  lines: PaidLine[],
): Promise<void> => {
  const skuIds = [...new Set(lines.map(({ skuId }) => skuId))].sort();
  const ids = Prisma.join(skuIds.map((id) => Prisma.sql`${id}::uuid`));
  const cartItems = await transaction.$queryRaw<LockedCartItem[]>(
    Prisma.sql`
      SELECT ci.id, ci.sku_id AS "skuId", ci.quantity
      FROM cart_items ci
      JOIN carts c ON c.id = ci.cart_id
      WHERE c.client_id = ${clientId}::uuid
        AND ci.sku_id IN (${ids})
      ORDER BY ci.sku_id
      FOR UPDATE OF ci
    `,
  );
  const paid = new Map<string, number>();
  for (const { skuId, quantity } of lines) {
    paid.set(skuId, (paid.get(skuId) ?? 0) + quantity);
  }

  // One statement for the items that keep a quantity and one for those the
  // payment used up, however many lines the order has. A raw UPDATE
  // bypasses Prisma's @updatedAt, so updated_at is set here.
  const reduced: Prisma.Sql[] = [];
  const emptied: string[] = [];
  for (const item of cartItems) {
    const quantity = item.quantity - (paid.get(item.skuId) ?? 0);
    if (quantity > 0) {
      reduced.push(Prisma.sql`(${item.id}::uuid, ${quantity}::int)`);
    } else {
      emptied.push(item.id);
    }
  }

  if (reduced.length > 0) {
    await transaction.$executeRaw(
      Prisma.sql`
        UPDATE cart_items AS ci
        SET quantity = r.quantity, updated_at = now()
        FROM (VALUES ${Prisma.join(reduced)}) AS r(id, quantity)
        WHERE ci.id = r.id
      `,
    );
  }
  if (emptied.length > 0) {
    await transaction.cartItem.deleteMany({
      where: { id: { in: emptied } },
    });
  }
};
