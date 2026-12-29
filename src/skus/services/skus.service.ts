import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Prisma,
  type ProductSku,
  StockMovementReason,
  UserRole,
} from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import {
  PROBLEM_TYPE,
  type ProblemDetail,
  ProblemException,
} from '../../common/problems';
import type { EnvironmentVariables } from '../../config/env.validation';
import { IMAGE_INCLUDE, imageResponse } from '../../images/image-response';
import {
  initialStock,
  StockLedgerService,
} from '../../notifications/stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import { PaymentLinkRefreshService } from '../../payments/services/links/payment-link-refresh.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ON_SALE } from '../../products/on-sale';
import { skuImages, skuSummary } from '../sku-response';
import { CreateSkuRequest, UpdateSkuRequest } from '../skus.dto';
import type { SkuDetailResponse, SkuResponse } from '../types/skus.types';

const SKU_DETAIL_INCLUDE = {
  product: {
    select: {
      images: {
        where: { isFallback: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: IMAGE_INCLUDE,
      },
    },
  },
  imageAssignments: {
    orderBy: [{ createdAt: 'asc' }, { imageId: 'asc' }],
    include: {
      image: { include: IMAGE_INCLUDE },
    },
  },
} satisfies Prisma.ProductSkuInclude;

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

interface StockChangedDetail extends ProblemDetail {
  currentStockQuantity: number;
}

const stockChanged = (currentStockQuantity: number): ProblemException => {
  const problem: StockChangedDetail = {
    type: PROBLEM_TYPE.STOCK_CHANGED,
    title: 'Stock changed since it was counted',
    status: 409,
    currentStockQuantity,
  };

  return new ProblemException(problem);
};

const visibleSkuWhere = (
  user?: SessionPrincipal,
): Prisma.ProductSkuWhereInput =>
  user?.role === UserRole.MANAGER ? {} : { product: ON_SALE };

@Injectable()
export class SkusService {
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: StockLedgerService,
    private readonly notifications: StockNotificationProducer,
    private readonly paymentLinks: PaymentLinkRefreshService,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async create(
    input: CreateSkuRequest,
    user: SessionPrincipal,
  ): Promise<SkuResponse> {
    const sku = await this.prisma.$transaction(async (transaction) => {
      // A new SKU adds to the product's total stock, so it takes the same
      // product lock as every other stock change and can start a new cycle.
      const locked = await this.ledger.lock(transaction, [input.productId]);
      if (!locked.productIds.has(input.productId)) {
        throw new NotFoundException();
      }

      const { result: created, transitions } = await this.ledger.measure(
        transaction,
        [input.productId],
        () =>
          transaction.productSku.create({
            data: {
              productId: input.productId,
              skuCode: input.skuCode,
              size: input.size,
              color: input.color,
              price: input.price,
              stockQuantity: input.stockQuantity,
              stockMovements: initialStock(input.stockQuantity, user.id),
            },
          }),
      );
      // Stock only rises here, so the evaluation can raise the cycle but never
      // queues an email.
      await this.ledger.evaluate(transaction, transitions);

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

    const { primaryImageId, imageSource } = skuImages(
      sku.imageAssignments,
      sku.product.images,
    );
    const images =
      imageSource === 'sku'
        ? sku.imageAssignments.map(({ image }) => image)
        : sku.product.images;

    return {
      ...this.skuResponse(sku),
      images: images.map(imageResponse),
      primaryImageId,
      imageSource,
    };
  }

  async update(
    skuId: string,
    input: UpdateSkuRequest,
    user: SessionPrincipal,
  ): Promise<SkuResponse> {
    const result = await this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.productSku.findUnique({
        where: { id: skuId },
        select: { productId: true },
      });
      if (!existing) throw new NotFoundException();

      const { skus } = await this.ledger.lock(
        transaction,
        [existing.productId],
        [skuId],
      );
      const locked = skus.get(skuId);
      if (!locked) throw new NotFoundException();
      // Compared under the lock, so a sale stored after the manager counted
      // refuses the count instead of being erased by it.
      if (
        input.expectedStockQuantity !== undefined &&
        input.expectedStockQuantity !== locked.stockQuantity
      ) {
        throw stockChanged(locked.stockQuantity);
      }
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
      const { result: sku, transitions } = await this.ledger.measure(
        transaction,
        [existing.productId],
        async () => {
          if (input.stockQuantity !== undefined) {
            await this.ledger.move(
              transaction,
              [
                {
                  skuId,
                  quantity: input.stockQuantity - locked.stockQuantity,
                },
              ],
              { reason: StockMovementReason.COUNT, changedBy: user.id },
            );
          }

          return transaction.productSku.update({
            where: { id: skuId },
            data: {
              skuCode: input.skuCode,
              size: input.size,
              color: input.color,
              price: input.price,
            },
          });
        },
      );
      const notificationIds = await this.ledger.evaluate(
        transaction,
        transitions,
      );

      return { sku, notificationIds };
    });

    await this.notifications.enqueue(result.notificationIds);
    if (input.price !== undefined || input.stockQuantity !== undefined) {
      await this.paymentLinks.refresh(result.sku.productId);
    }
    return this.skuResponse(result.sku);
  }

  private skuResponse(sku: SkuCore): SkuResponse {
    return {
      ...skuSummary(sku, this.currency),
      createdAt: sku.createdAt.toISOString(),
      updatedAt: sku.updatedAt.toISOString(),
    };
  }
}
