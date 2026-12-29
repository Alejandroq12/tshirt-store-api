import type { StockMovementReason } from '@prisma/client';

import type { ImageAssetResponse } from '../../images/types/images.types';

export interface SkuSummaryResponse {
  id: string;
  productId: string;
  skuCode: string;
  size: string;
  color: string;
  price: string;
  currency: string;
  stockQuantity: number;
}

export interface SkuImages {
  imageIds: string[];
  primaryImageId: string | null;
  imageSource: 'sku' | 'product' | 'none';
}

export interface SkuResponse extends SkuSummaryResponse {
  createdAt: string;
  updatedAt: string;
}

export interface SkuDetailResponse extends SkuResponse {
  images: ImageAssetResponse[];
  primaryImageId: SkuImages['primaryImageId'];
  imageSource: SkuImages['imageSource'];
}

export interface StockMovementResponse {
  id: string;
  reason: Lowercase<StockMovementReason>;
  quantity: number;
  stockAfter: number;
  orderId: string | null;
  changedBy: string | null;
  createdAt: string;
}

export interface StockMovementPageResponse {
  items: StockMovementResponse[];
  pagination: { limit: number; offset: number; total: number };
}
