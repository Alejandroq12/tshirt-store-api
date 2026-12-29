import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Product, UserRole } from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import { pageSize } from '../../common/pagination/page-size';
import type { EnvironmentVariables } from '../../config/env.validation';
import { IMAGE_INCLUDE, imageResponse } from '../../images/image-response';
import { PaymentLinkRefreshService } from '../../payments/services/links/payment-link-refresh.service';
import { PrismaService } from '../../prisma/prisma.service';
import { skuImages, skuSummary } from '../../skus/sku-response';
import { ON_SALE } from '../on-sale';
import {
  CreateProductRequest,
  LikeUpdateRequest,
  ListProductsQuery,
  ProductStatus,
  UpdateProductRequest,
} from '../products.dto';
import type {
  ProductResponse,
  LikeStateResponse,
  ProductPageResponse,
  ProductDetailResponse,
} from '../types/products.types';

const PRODUCT_LIST_INCLUDE = {
  category: { select: { id: true, name: true, slug: true } },
  images: {
    where: { isFallback: true, isProductPrimary: true },
    select: { url: true },
    take: 1,
  },
} satisfies Prisma.ProductInclude;

const PRODUCT_DETAIL_INCLUDE = {
  category: { select: { id: true, name: true, slug: true } },
  images: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: IMAGE_INCLUDE,
  },
  skus: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      imageAssignments: {
        orderBy: [{ createdAt: 'asc' }, { imageId: 'asc' }],
        select: { imageId: true, isPrimary: true },
      },
    },
  },
} satisfies Prisma.ProductInclude;

type ProductDetailRecord = Prisma.ProductGetPayload<{
  include: typeof PRODUCT_DETAIL_INCLUDE;
}>;

type ProductCore = Pick<
  Product,
  | 'id'
  | 'categoryId'
  | 'name'
  | 'description'
  | 'isActive'
  | 'deletedAt'
  | 'createdAt'
  | 'updatedAt'
>;

const statusOf = (product: Pick<Product, 'isActive' | 'deletedAt'>) => {
  if (product.deletedAt) return ProductStatus.RETIRED;
  return product.isActive ? ProductStatus.ACTIVE : ProductStatus.INACTIVE;
};

const productResponse = (product: ProductCore): ProductResponse => ({
  id: product.id,
  categoryId: product.categoryId,
  name: product.name,
  description: product.description,
  status: statusOf(product),
  retiredAt: product.deletedAt?.toISOString() ?? null,
  createdAt: product.createdAt.toISOString(),
  updatedAt: product.updatedAt.toISOString(),
});

const visibleProductWhere = (
  user?: SessionPrincipal,
): Prisma.ProductWhereInput => (user?.role === UserRole.MANAGER ? {} : ON_SALE);

const clientIdOf = (user?: SessionPrincipal): string | undefined =>
  user?.role === UserRole.CLIENT ? user.id : undefined;

@Injectable()
export class ProductsService {
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentLinks: PaymentLinkRefreshService,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async list(
    query: ListProductsQuery,
    user?: SessionPrincipal,
  ): Promise<ProductPageResponse> {
    const where: Prisma.ProductWhereInput = {
      ...visibleProductWhere(user),
      ...(query.category === undefined
        ? {}
        : { category: { slug: query.category } }),
    };
    const limit = pageSize(query.limit);
    const [products, total] = await this.prisma.$transaction([
      this.prisma.product.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.offset,
        take: limit,
        include: PRODUCT_LIST_INCLUDE,
      }),
      this.prisma.product.count({ where }),
    ]);
    const clientId = clientIdOf(user);
    const likedIds = new Set(
      clientId && products.length > 0
        ? (
            await this.prisma.productLike.findMany({
              where: {
                clientId,
                productId: { in: products.map(({ id }) => id) },
              },
              select: { productId: true },
            })
          ).map(({ productId }) => productId)
        : [],
    );

    return {
      items: products.map((product) => ({
        id: product.id,
        category: product.category,
        name: product.name,
        description: product.description,
        status: statusOf(product),
        primaryImageUrl: product.images[0]?.url ?? null,
        liked: clientId ? likedIds.has(product.id) : null,
      })),
      pagination: { limit, offset: query.offset, total },
    };
  }

  async create(input: CreateProductRequest): Promise<ProductResponse> {
    await this.requireCategory(this.prisma, input.categoryId);

    return productResponse(
      await this.prisma.product.create({
        data: {
          categoryId: input.categoryId,
          name: input.name,
          description: input.description,
        },
      }),
    );
  }

  async get(
    productId: string,
    user?: SessionPrincipal,
  ): Promise<ProductDetailResponse> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, ...visibleProductWhere(user) },
      include: PRODUCT_DETAIL_INCLUDE,
    });

    if (!product) throw new NotFoundException();

    const clientId = clientIdOf(user);
    const liked = clientId
      ? (await this.prisma.productLike.findFirst({
          where: { clientId, productId },
          select: { clientId: true },
        })) !== null
      : null;

    return this.detailResponse(product, liked);
  }

  async update(
    productId: string,
    input: UpdateProductRequest,
  ): Promise<ProductResponse> {
    const product = await this.prisma.$transaction(async (transaction) => {
      // The status checks and the write read one locked row, so two
      // concurrent retirements cannot both stamp their own retiredAt, and the
      // response is the state this update left.
      const locked = await transaction.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM products WHERE id = ${productId}::uuid FOR UPDATE`,
      );
      if (locked.length === 0) throw new NotFoundException();

      const current = await transaction.product.findUniqueOrThrow({
        where: { id: productId },
        select: { deletedAt: true },
      });

      if (input.categoryId !== undefined) {
        await this.requireCategory(transaction, input.categoryId);
      }
      if (
        current.deletedAt &&
        input.status !== undefined &&
        input.status !== ProductStatus.RETIRED
      ) {
        throw new ConflictException();
      }
      if (input.status === ProductStatus.ACTIVE) {
        await this.requireUsablePrimaryImage(transaction, productId);
      }

      return transaction.product.update({
        where: { id: productId },
        data: {
          categoryId: input.categoryId,
          name: input.name,
          description: input.description,
          ...this.lifecycleUpdate(input.status, current.deletedAt),
        },
      });
    });

    if (input.status !== undefined) {
      await this.paymentLinks.refresh(product.id);
    }
    return productResponse(product);
  }

  async setLiked(
    productId: string,
    input: LikeUpdateRequest,
    user: SessionPrincipal,
  ): Promise<LikeStateResponse> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, ...visibleProductWhere(user) },
      select: { id: true },
    });

    if (!product) throw new NotFoundException();

    if (input.liked) {
      // One statement, ON CONFLICT DO NOTHING. An upsert reads the row back, so
      // an unlike in between made it answer 404 for a product that exists.
      await this.prisma.productLike.createMany({
        data: [{ clientId: user.id, productId }],
        skipDuplicates: true,
      });
    } else {
      await this.prisma.productLike.deleteMany({
        where: { clientId: user.id, productId },
      });
    }

    // PostgreSQL matched the path id in any case; the stored id is the one
    // every other response carries.
    return { productId: product.id, liked: input.liked };
  }

  private async requireCategory(
    client: Prisma.TransactionClient,
    categoryId: string,
  ): Promise<void> {
    const category = await client.category.findUnique({
      where: { id: categoryId },
      select: { id: true },
    });

    if (!category) throw new NotFoundException();
  }

  private async requireUsablePrimaryImage(
    transaction: Prisma.TransactionClient,
    productId: string,
  ): Promise<void> {
    const image = await transaction.productImage.findFirst({
      where: {
        productId,
        isFallback: true,
        isProductPrimary: true,
        url: { not: '' },
        s3Key: { not: '' },
        skuAssignments: { none: {} },
      },
      select: { id: true },
    });

    if (!image) throw new ConflictException();
  }

  private lifecycleUpdate(
    status: ProductStatus | undefined,
    retiredAt: Date | null,
  ): Prisma.ProductUncheckedUpdateInput {
    if (status === ProductStatus.ACTIVE) {
      return { isActive: true, deletedAt: null };
    }
    if (status === ProductStatus.INACTIVE) {
      return { isActive: false, deletedAt: null };
    }
    if (status === ProductStatus.RETIRED) {
      return { isActive: false, deletedAt: retiredAt ?? new Date() };
    }
    return {};
  }

  private detailResponse(
    product: ProductDetailRecord,
    liked: boolean | null,
  ): ProductDetailResponse {
    const fallbackImages = product.images.filter(
      ({ isFallback }) => isFallback,
    );

    return {
      ...productResponse(product),
      category: product.category,
      imageAssets: product.images.map(imageResponse),
      fallbackImageIds: fallbackImages.map(({ id }) => id),
      primaryImageId:
        fallbackImages.find(({ isProductPrimary }) => isProductPrimary)?.id ??
        null,
      skus: product.skus.map((sku) => ({
        ...skuSummary(sku, this.currency),
        ...skuImages(sku.imageAssignments, fallbackImages),
      })),
      liked,
    };
  }
}
