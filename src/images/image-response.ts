import type { Prisma, ProductImage, SkuImageAssignment } from '@prisma/client';

import type { ImageAssetResponse } from './types/images.types';

// What imageResponse needs beyond the image's own columns. The order decides the
// order of skuIds in every response.
export const IMAGE_INCLUDE = {
  skuAssignments: {
    orderBy: [{ createdAt: 'asc' }, { skuId: 'asc' }],
    select: { skuId: true, isPrimary: true },
  },
} satisfies Prisma.ProductImageInclude;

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
