import type { ProductImage, SkuImageAssignment } from '@prisma/client';

import type { ImageAssetResponse } from './types/images.types';

type ImageRecord = Pick<
  ProductImage,
  'id' | 'productId' | 'url' | 'isProductPrimary' | 'createdAt'
> & {
  skuAssignments: Pick<SkuImageAssignment, 'skuId' | 'isPrimary'>[];
};

export const imageResponse = (image: ImageRecord): ImageAssetResponse => ({
  id: image.id,
  productId: image.productId,
  url: image.url,
  skuIds: image.skuAssignments.map(({ skuId }) => skuId),
  isProductPrimary: image.isProductPrimary,
  primaryForSkuIds: image.skuAssignments
    .filter(({ isPrimary }) => isPrimary)
    .map(({ skuId }) => skuId),
  createdAt: image.createdAt.toISOString(),
});
