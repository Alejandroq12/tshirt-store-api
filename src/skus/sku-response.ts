import type {
  ProductImage,
  ProductSku,
  SkuImageAssignment,
} from '@prisma/client';

import type { SkuImages, SkuSummaryResponse } from './types/skus.types';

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

// A SKU shows its own images when it has any, the product's fallback images
// otherwise. The two are never mixed.
export const skuImages = (
  ownImages: Pick<SkuImageAssignment, 'imageId' | 'isPrimary'>[],
  fallbackImages: Pick<ProductImage, 'id' | 'isProductPrimary'>[],
): SkuImages => {
  if (ownImages.length > 0) {
    return {
      imageIds: ownImages.map(({ imageId }) => imageId),
      primaryImageId:
        ownImages.find(({ isPrimary }) => isPrimary)?.imageId ?? null,
      imageSource: 'sku',
    };
  }

  return {
    imageIds: fallbackImages.map(({ id }) => id),
    primaryImageId:
      fallbackImages.find(({ isProductPrimary }) => isProductPrimary)?.id ??
      null,
    imageSource: fallbackImages.length > 0 ? 'product' : 'none',
  };
};
