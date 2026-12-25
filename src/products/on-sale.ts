import type { Prisma, Product } from '@prisma/client';

// A product is on sale while it is active and not retired. ON_SALE asks the
// database and isOnSale a product already read; both state the same rule.
export const ON_SALE = {
  isActive: true,
  deletedAt: null,
} as const satisfies Prisma.ProductWhereInput;

export const isOnSale = (
  product: Pick<Product, 'isActive' | 'deletedAt'>,
): boolean => product.isActive && product.deletedAt === null;
