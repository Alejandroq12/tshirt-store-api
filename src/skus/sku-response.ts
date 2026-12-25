import type { ProductSku } from '@prisma/client';

import type { SkuSummaryResponse } from './types/skus.types';

type SkuRecord = Pick<
  ProductSku,
  'id' | 'productId' | 'skuCode' | 'size' | 'color' | 'price' | 'stockQuantity'
>;

// The fields a SKU shows both on its own and inside its product.
export const skuSummary = (
  sku: SkuRecord,
  currency: string,
): SkuSummaryResponse => ({
  id: sku.id,
  productId: sku.productId,
  skuCode: sku.skuCode,
  size: sku.size,
  color: sku.color,
  price: sku.price.toFixed(2),
  currency,
  stockQuantity: sku.stockQuantity,
});
