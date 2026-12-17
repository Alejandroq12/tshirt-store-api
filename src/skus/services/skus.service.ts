import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type ProductSku, UserRole } from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import type { EnvironmentVariables } from '../../config/env.validation';
import { StockCycleService } from '../../notifications/stock-cycle/stock-cycle.service';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateSkuRequest, UpdateSkuRequest } from '../skus.dto';
import type {
  ImageAssetResponse,
  SkuDetailResponse,
  SkuResponse,
} from '../types/skus.types';

const SKU_DETAIL_INCLUDE = {
  product: {
    select: {
      images: {
        where: { isFallback: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: {
          skuAssignments: {
            orderBy: [{ createdAt: 'asc' }, { skuId: 'asc' }],
            select: { skuId: true, isPrimary: true },
          },
        },
      },
    },
  },
  imageAssignments: {
    orderBy: [{ createdAt: 'asc' }, { imageId: 'asc' }],
    include: {
      image: {
        include: {
          skuAssignments: {
            orderBy: [{ createdAt: 'asc' }, { skuId: 'asc' }],
            select: { skuId: true, isPrimary: true },
          },
        },
      },
    },
  },
} satisfies Prisma.ProductSkuInclude;

type SkuDetailRecord = Prisma.ProductSkuGetPayload<{
  include: typeof SKU_DETAIL_INCLUDE;
}>;

type ResolvedImage =
  | SkuDetailRecord['product']['images'][number]
  | SkuDetailRecord['imageAssignments'][number]['image'];

type SkuCore = Pick<
  ProductSku,
  | 'id'
  | 'productId'
  | 'skuCode'
  | 'size'
  | 'color'
  | 'price'
  | 'stockQuantity'
  | 'createdAt'
  | 'updatedAt'
>;

const visibleSkuWhere = (
  user?: SessionPrincipal,
): Prisma.ProductSkuWhereInput =>
  user?.role === UserRole.MANAGER
    ? {}
    : { product: { isActive: true, deletedAt: null } };

@Injectable()
export class SkusService {
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stockCycle: StockCycleService,
    private readonly notifications: StockNotificationProducer,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async create(input: CreateSkuRequest): Promise<SkuResponse> {
    const sku = await this.prisma.$transaction(async (transaction) => {
      // A new SKU adds to the product's total stock, so it takes the same
      // product lock as every other stock change and can start a new cycle.
      const locked = await transaction.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM products WHERE id = ${input.productId}::uuid FOR UPDATE`,
      );
      if (locked.length === 0) throw new NotFoundException();

      const totalBefore = await this.stockCycle.totalStock(
        transaction,
        input.productId,
      );
      const created = await transaction.productSku.create({
        data: {
          productId: input.productId,
          skuCode: input.skuCode,
          size: input.size,
          color: input.color,
          price: input.price,
          stockQuantity: input.stockQuantity,
        },
      });
      const totalAfter = await this.stockCycle.totalStock(
        transaction,
        input.productId,
      );
      // Stock only rises here, so the evaluation can raise the cycle but never
      // queues an email.
      await this.stockCycle.evaluate(
        transaction,
        input.productId,
        totalBefore,
        totalAfter,
      );

      return created;
    });

    return this.skuResponse(sku);
  }

  async get(
    skuId: string,
    user?: SessionPrincipal,
  ): Promise<SkuDetailResponse> {
    const sku = await this.prisma.productSku.findFirst({
      where: { id: skuId, ...visibleSkuWhere(user) },
      include: SKU_DETAIL_INCLUDE,
    });

    if (!sku) throw new NotFoundException();

    const usesSkuImages = sku.imageAssignments.length > 0;
    const images = usesSkuImages
      ? sku.imageAssignments.map(({ image }) => image)
      : sku.product.images;
    const primaryImageId = usesSkuImages
      ? (sku.imageAssignments.find(({ isPrimary }) => isPrimary)?.imageId ??
        null)
      : (images.find(({ isProductPrimary }) => isProductPrimary)?.id ?? null);

    return {
      ...this.skuResponse(sku),
      images: images.map((image) => this.imageResponse(image)),
      primaryImageId,
      imageSource: usesSkuImages
        ? 'sku'
        : images.length > 0
          ? 'product'
          : 'none',
    };
  }

  async update(skuId: string, input: UpdateSkuRequest): Promise<SkuResponse> {
    const result = await this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.productSku.findUnique({
        where: { id: skuId },
        select: { productId: true },
      });
      if (!existing) throw new NotFoundException();

      await transaction.$queryRaw(
        Prisma.sql`SELECT id FROM products WHERE id = ${existing.productId}::uuid FOR UPDATE`,
      );
      if (input.skuCode !== undefined) {
        // The code and the retirement are both read under the product lock: a
        // rename committed before the lock would otherwise make a change look
        // like a repeat. A retired product keeps its codes, so they are never
        // reused.
        const current = await transaction.productSku.findUniqueOrThrow({
          where: { id: skuId },
          select: { skuCode: true },
        });
        if (input.skuCode !== current.skuCode) {
          const product = await transaction.product.findUnique({
            where: { id: existing.productId },
            select: { deletedAt: true },
          });
          if (product?.deletedAt) throw new ConflictException();
        }
      }
      const totalBefore = await this.stockCycle.totalStock(
        transaction,
        existing.productId,
      );
      const sku = await transaction.productSku.update({
        where: { id: skuId },
        data: {
          skuCode: input.skuCode,
          size: input.size,
          color: input.color,
          price: input.price,
          stockQuantity: input.stockQuantity,
        },
      });
      const totalAfter = await this.stockCycle.totalStock(
        transaction,
        existing.productId,
      );
      const notificationIds = await this.stockCycle.evaluate(
        transaction,
        existing.productId,
        totalBefore,
        totalAfter,
      );

      return { sku, notificationIds };
    });

    await this.notifications.enqueue(result.notificationIds);
    return this.skuResponse(result.sku);
  }

  private skuResponse(sku: SkuCore): SkuResponse {
    return {
      id: sku.id,
      productId: sku.productId,
      skuCode: sku.skuCode,
      size: sku.size,
      color: sku.color,
      price: sku.price.toFixed(2),
      currency: this.currency,
      stockQuantity: sku.stockQuantity,
      createdAt: sku.createdAt.toISOString(),
      updatedAt: sku.updatedAt.toISOString(),
    };
  }

  private imageResponse(image: ResolvedImage): ImageAssetResponse {
    return {
      id: image.id,
      productId: image.productId,
      url: image.url,
      skuIds: image.skuAssignments.map(({ skuId }) => skuId),
      isProductPrimary: image.isProductPrimary,
      primaryForSkuIds: image.skuAssignments
        .filter(({ isPrimary }) => isPrimary)
        .map(({ skuId }) => skuId),
      createdAt: image.createdAt.toISOString(),
    };
  }
}
