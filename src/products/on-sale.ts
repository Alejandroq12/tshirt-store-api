import type { Prisma } from '@prisma/client';

// A product is on sale while it is active and not retired.
export const ON_SALE = {
  isActive: true,
  deletedAt: null,
} as const satisfies Prisma.ProductWhereInput;
