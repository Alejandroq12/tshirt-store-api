import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import type { EnvironmentVariables } from '../../config/env.validation';
import type { StockCycleService } from '../../notifications/stock-cycle/stock-cycle.service';
import { StockLedgerService } from '../../notifications/stock-cycle/stock-ledger.service';
import type { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import type { PaymentLinkRefreshService } from '../../payments/services/links/payment-link-refresh.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CreateSkuRequest, UpdateSkuRequest } from '../skus.dto';
import { SkusService } from './skus.service';

const NOW = new Date('2026-08-28T12:00:00.000Z');
const SKU = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  skuCode: 'CREW-BLUE-M',
  size: 'M',
  color: 'Blue',
  price: new Prisma.Decimal('19.90'),
  stockQuantity: 4,
  createdAt: NOW,
  updatedAt: NOW,
};
const MANAGER: SessionPrincipal = {
  id: '11111111-1111-4111-8111-111111111111',
  role: 'MANAGER',
  sessionId: '22222222-2222-4222-8222-222222222222',
};

const prismaError = (code: string): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('database constraint failed', {
    code,
    clientVersion: '6.19.3',
  });

describe('SkusService', () => {
  const productFindUnique = jest.fn();
  const skuCreate = jest.fn();
  const skuFindFirst = jest.fn();
  const skuFindUnique = jest.fn();
  const skuFindUniqueOrThrow = jest.fn();
  const skuUpdate = jest.fn();
  const queryRaw = jest.fn();
  const executeRaw = jest.fn();
  const transaction = jest.fn();
  const evaluateStockCycle = jest.fn();
  const enqueueNotifications = jest.fn();
  const refreshPaymentLinks = jest.fn();
  let lockedProducts: Array<{ id: string }>;
  let lockedSkus: Array<{
    id: string;
    productId: string;
    stockQuantity: number;
  }>;
  let productTotals: number[];
  const transactionClient = {
    product: { findUnique: productFindUnique },
    productSku: {
      create: skuCreate,
      findUnique: skuFindUnique,
      findUniqueOrThrow: skuFindUniqueOrThrow,
      update: skuUpdate,
    },
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  };
  const prisma = {
    productSku: { findFirst: skuFindFirst },
    $transaction: transaction,
  } as unknown as PrismaService;
  const stockCycle = {
    evaluate: evaluateStockCycle,
  } as unknown as StockCycleService;
  const notifications = {
    enqueue: enqueueNotifications,
  } as unknown as StockNotificationProducer;
  const service = new SkusService(
    prisma,
    new StockLedgerService(stockCycle),
    notifications,
    {
      refresh: refreshPaymentLinks,
    } as unknown as PaymentLinkRefreshService,
    {
      get: () => 'USD',
    } as unknown as ConfigService<EnvironmentVariables, true>,
  );
  const create = (input: CreateSkuRequest) => service.create(input, MANAGER);
  const update = (input: UpdateSkuRequest) =>
    service.update(SKU.id, input, MANAGER);
  const queryText = (call: number): string =>
    (queryRaw.mock.calls[call] as [Prisma.Sql])[0].strings.join('');
  // Invocation order of each grouped totals read, before and after.
  const totalsReads = (): number[] =>
    queryRaw.mock.calls.flatMap((_call, index) =>
      queryText(index).includes('GROUP BY product_id')
        ? [queryRaw.mock.invocationCallOrder[index]]
        : [],
    );

  beforeEach(() => {
    jest.clearAllMocks();
    skuCreate.mockResolvedValue(SKU);
    skuFindFirst.mockResolvedValue(null);
    productFindUnique.mockResolvedValue({ deletedAt: null });
    skuFindUnique.mockResolvedValue({ productId: SKU.productId });
    skuFindUniqueOrThrow.mockResolvedValue({ skuCode: SKU.skuCode });
    skuUpdate.mockResolvedValue(SKU);
    lockedProducts = [{ id: SKU.productId }];
    lockedSkus = [{ id: SKU.id, productId: SKU.productId, stockQuantity: 4 }];
    productTotals = [];
    queryRaw.mockImplementation((query: Prisma.Sql) => {
      const text = query.strings.join('');
      if (text.includes('GROUP BY product_id')) {
        const total = productTotals.shift() ?? 4;
        return Promise.resolve([
          { productId: SKU.productId, total: BigInt(total) },
        ]);
      }
      if (text.includes('FROM products')) {
        return Promise.resolve(lockedProducts);
      }
      return Promise.resolve(lockedSkus);
    });
    transaction.mockImplementation(
      (work: (client: Prisma.TransactionClient) => Promise<unknown>) =>
        work(transactionClient as unknown as Prisma.TransactionClient),
    );
    evaluateStockCycle.mockResolvedValue([]);
    enqueueNotifications.mockResolvedValue(undefined);
  });

  it('creates a SKU without converting its decimal string to a number', async () => {
    const input = {
      productId: SKU.productId,
      skuCode: SKU.skuCode,
      size: SKU.size,
      color: SKU.color,
      price: '19.90',
      stockQuantity: 4,
    };

    const response = await create(input);

    expect(skuCreate).toHaveBeenCalledWith({
      data: {
        ...input,
        stockMovements: {
          create: {
            reason: 'INITIAL',
            quantity: 4,
            stockAfter: 4,
            changedBy: MANAGER.id,
          },
        },
      },
    });
    expect(response).toEqual({
      id: SKU.id,
      productId: SKU.productId,
      skuCode: SKU.skuCode,
      size: SKU.size,
      color: SKU.color,
      price: '19.90',
      currency: 'USD',
      stockQuantity: 4,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
  });

  it('rejects creation when the product does not exist', async () => {
    lockedProducts = [];

    await expect(
      create({
        productId: SKU.productId,
        skuCode: SKU.skuCode,
        size: SKU.size,
        color: SKU.color,
        price: '19.90',
        stockQuantity: 4,
      }),
    ).rejects.toThrow(NotFoundException);
    expect(skuCreate).not.toHaveBeenCalled();
    expect(evaluateStockCycle).not.toHaveBeenCalled();
  });

  it('locks the product and evaluates the stock a new SKU adds in one transaction', async () => {
    productTotals = [2, 22];

    await create({
      productId: SKU.productId,
      skuCode: 'CREW-RED-M',
      size: 'M',
      color: 'Red',
      price: '19.90',
      stockQuantity: 20,
    });

    const [lock] = queryRaw.mock.calls[0] as [Prisma.Sql];
    expect(lock.strings.join('')).toContain(
      'SELECT id FROM products WHERE id IN (',
    );
    expect(lock.strings.join('')).toContain('FOR UPDATE');
    expect(lock.values).toEqual([SKU.productId]);
    const [before, after] = totalsReads();
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(before);
    expect(before).toBeLessThan(skuCreate.mock.invocationCallOrder[0]);
    expect(skuCreate.mock.invocationCallOrder[0]).toBeLessThan(after);
    expect(evaluateStockCycle).toHaveBeenCalledWith(
      transactionClient,
      SKU.productId,
      2,
      22,
    );
    expect(enqueueNotifications).not.toHaveBeenCalled();
  });

  it('propagates a duplicate skuCode or size/color on create for the global 409 mapping', async () => {
    const duplicate = prismaError('P2002');
    skuCreate.mockRejectedValue(duplicate);

    await expect(
      create({
        productId: SKU.productId,
        skuCode: SKU.skuCode,
        size: SKU.size,
        color: SKU.color,
        price: '19.90',
        stockQuantity: 4,
      }),
    ).rejects.toBe(duplicate);
    expect(skuCreate).toHaveBeenCalledTimes(1);
    expect(evaluateStockCycle).not.toHaveBeenCalled();
  });

  it('resolves product fallback images for an anonymous caller', async () => {
    skuFindFirst.mockResolvedValue({
      ...SKU,
      product: {
        images: [
          {
            id: 'fallback-image',
            productId: SKU.productId,
            url: 'https://cdn.example.com/fallback.webp',
            s3Key: 'fallback.webp',
            isFallback: true,
            isProductPrimary: true,
            createdAt: NOW,
            skuAssignments: [],
          },
        ],
      },
      imageAssignments: [],
    });

    const response = await service.get(SKU.id);

    const call = (
      skuFindFirst.mock.calls as Array<
        [{ where: Record<string, unknown>; include: object }]
      >
    )[0][0];
    expect(call.where).toEqual({
      id: SKU.id,
      product: { isActive: true, deletedAt: null },
    });
    expect(response.images).toEqual([
      {
        id: 'fallback-image',
        productId: SKU.productId,
        url: 'https://cdn.example.com/fallback.webp',
        skuIds: [],
        isProductPrimary: true,
        primaryForSkuIds: [],
        createdAt: NOW.toISOString(),
      },
    ]);
    expect(response.primaryImageId).toBe('fallback-image');
    expect(response.imageSource).toBe('product');
  });

  it('resolves SKU-specific images and exposes all their assignments', async () => {
    const image = {
      id: 'sku-image',
      productId: SKU.productId,
      url: 'https://cdn.example.com/sku.webp',
      s3Key: 'sku.webp',
      isFallback: false,
      isProductPrimary: false,
      createdAt: NOW,
      skuAssignments: [
        { skuId: SKU.id, isPrimary: true },
        { skuId: 'other-sku', isPrimary: false },
      ],
    };
    skuFindFirst.mockResolvedValue({
      ...SKU,
      product: { images: [] },
      imageAssignments: [{ imageId: image.id, isPrimary: true, image }],
    });

    const response = await service.get(SKU.id, MANAGER);

    const call = (
      skuFindFirst.mock.calls as Array<
        [{ where: Record<string, unknown>; include: object }]
      >
    )[0][0];
    expect(call.where).toEqual({ id: SKU.id });
    expect(response.images[0]).toEqual({
      id: image.id,
      productId: SKU.productId,
      url: image.url,
      skuIds: [SKU.id, 'other-sku'],
      isProductPrimary: false,
      primaryForSkuIds: [SKU.id],
      createdAt: NOW.toISOString(),
    });
    expect(response.primaryImageId).toBe(image.id);
    expect(response.imageSource).toBe('sku');
  });

  it('prefers SKU-specific images over product fallback images', async () => {
    const fallback = {
      id: 'fallback-image',
      productId: SKU.productId,
      url: 'https://cdn.example.com/fallback.webp',
      s3Key: 'fallback.webp',
      isFallback: true,
      isProductPrimary: true,
      createdAt: NOW,
      skuAssignments: [],
    };
    const image = {
      id: 'sku-image',
      productId: SKU.productId,
      url: 'https://cdn.example.com/sku.webp',
      s3Key: 'sku.webp',
      isFallback: false,
      isProductPrimary: false,
      createdAt: NOW,
      skuAssignments: [{ skuId: SKU.id, isPrimary: true }],
    };
    skuFindFirst.mockResolvedValue({
      ...SKU,
      product: { images: [fallback] },
      imageAssignments: [{ imageId: image.id, isPrimary: true, image }],
    });

    const response = await service.get(SKU.id);

    expect(response.images.map(({ id }) => id)).toEqual([image.id]);
    expect(response.primaryImageId).toBe(image.id);
    expect(response.imageSource).toBe('sku');
  });

  it("reports no primary when none of the SKU's own images is primary for it", async () => {
    const fallback = {
      id: 'fallback-image',
      productId: SKU.productId,
      url: 'https://cdn.example.com/fallback.webp',
      s3Key: 'fallback.webp',
      isFallback: true,
      isProductPrimary: true,
      createdAt: NOW,
      skuAssignments: [],
    };
    const shared = {
      id: 'shared-image',
      productId: SKU.productId,
      url: 'https://cdn.example.com/shared.webp',
      s3Key: 'shared.webp',
      isFallback: false,
      isProductPrimary: false,
      createdAt: NOW,
      skuAssignments: [
        { skuId: 'other-sku', isPrimary: true },
        { skuId: SKU.id, isPrimary: false },
      ],
    };
    skuFindFirst.mockResolvedValue({
      ...SKU,
      product: { images: [fallback] },
      imageAssignments: [
        { imageId: shared.id, isPrimary: false, image: shared },
      ],
    });

    const response = await service.get(SKU.id);

    expect(response.images.map(({ id }) => id)).toEqual([shared.id]);
    expect(response.images[0].primaryForSkuIds).toEqual(['other-sku']);
    expect(response.primaryImageId).toBeNull();
    expect(response.imageSource).toBe('sku');
  });

  it('reports no primary when the product fallback images have none', async () => {
    skuFindFirst.mockResolvedValue({
      ...SKU,
      product: {
        images: [
          {
            id: 'fallback-image',
            productId: SKU.productId,
            url: 'https://cdn.example.com/fallback.webp',
            s3Key: 'fallback.webp',
            isFallback: true,
            isProductPrimary: false,
            createdAt: NOW,
            skuAssignments: [],
          },
        ],
      },
      imageAssignments: [],
    });

    const response = await service.get(SKU.id, MANAGER);

    expect(response.images.map(({ id }) => id)).toEqual(['fallback-image']);
    expect(response.primaryImageId).toBeNull();
    expect(response.imageSource).toBe('product');
  });

  it('returns no image source when no images are available', async () => {
    skuFindFirst.mockResolvedValue({
      ...SKU,
      product: { images: [] },
      imageAssignments: [],
    });

    const response = await service.get(SKU.id, MANAGER);

    expect(response.images).toEqual([]);
    expect(response.primaryImageId).toBeNull();
    expect(response.imageSource).toBe('none');
  });

  it('hides missing or non-visible SKUs behind the same 404', async () => {
    await expect(service.get(SKU.id)).rejects.toThrow(NotFoundException);
  });

  it('updates only mutable SKU fields and preserves decimal strings', async () => {
    skuUpdate.mockResolvedValue({
      ...SKU,
      skuCode: 'CREW-GREEN-L',
      size: 'L',
      color: 'Green',
      price: new Prisma.Decimal('21.00'),
      stockQuantity: 0,
    });
    const input = {
      skuCode: 'CREW-GREEN-L',
      size: 'L',
      color: 'Green',
      price: '21.00',
      stockQuantity: 0,
    };

    const response = await update(input);

    expect(skuUpdate).toHaveBeenCalledWith({
      where: { id: SKU.id },
      data: {
        skuCode: input.skuCode,
        size: input.size,
        color: input.color,
        price: input.price,
      },
    });
    const [movement] = executeRaw.mock.calls[0] as [Prisma.Sql];
    expect(movement.values).toEqual([SKU.id, -4, 'COUNT', null, MANAGER.id]);
    expect(response).toMatchObject({
      skuCode: input.skuCode,
      size: input.size,
      color: input.color,
      price: '21.00',
      stockQuantity: 0,
    });
    expect(response).not.toHaveProperty('status');
  });

  it('updates only the price as a decimal string and leaves other fields untouched', async () => {
    skuUpdate.mockResolvedValue({ ...SKU, price: new Prisma.Decimal('21.00') });

    const response = await update({ price: '21.00' });

    expect(skuUpdate).toHaveBeenCalledWith({
      where: { id: SKU.id },
      data: {
        skuCode: undefined,
        size: undefined,
        color: undefined,
        price: '21.00',
      },
    });
    expect(response.price).toBe('21.00');
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('propagates a duplicate skuCode or size/color on update for the global 409 mapping', async () => {
    const duplicate = prismaError('P2002');
    skuUpdate.mockRejectedValue(duplicate);

    await expect(update({ skuCode: 'CREW-BLUE-L' })).rejects.toBe(duplicate);
    expect(skuUpdate).toHaveBeenCalledTimes(1);
  });

  it('locks the product and evaluates the aggregate stock change in one transaction', async () => {
    productTotals = [5, 2];
    evaluateStockCycle.mockResolvedValue(['notification-id']);

    await update({ stockQuantity: 2 });

    expect(skuFindUnique).toHaveBeenCalledWith({
      where: { id: SKU.id },
      select: { productId: true },
    });
    const [lock] = queryRaw.mock.calls[0] as [Prisma.Sql];
    expect(lock.strings.join('')).toContain(
      'SELECT id FROM products WHERE id IN (',
    );
    expect(lock.strings.join('')).toContain('FOR UPDATE');
    expect(lock.values).toEqual([SKU.productId]);
    const [skuLock] = queryRaw.mock.calls[1] as [Prisma.Sql];
    expect(skuLock.strings.join('')).toContain('FROM product_skus');
    expect(skuLock.strings.join('')).toContain('FOR UPDATE');
    expect(skuLock.values).toEqual([SKU.id]);
    expect(queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
      skuUpdate.mock.invocationCallOrder[0],
    );
    expect(evaluateStockCycle).toHaveBeenCalledWith(
      transactionClient,
      SKU.productId,
      5,
      2,
    );
    expect(transaction.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueNotifications.mock.invocationCallOrder[0],
    );
    expect(enqueueNotifications).toHaveBeenCalledWith(['notification-id']);
  });

  it('refuses a count made before the stock changed and stores nothing', async () => {
    lockedSkus[0].stockQuantity = 1;

    await expect(
      update({
        price: '21.00',
        stockQuantity: 9,
        expectedStockQuantity: 4,
      }),
    ).rejects.toMatchObject({
      problem: {
        type: 'urn:tshirt-store:problem:stock-changed',
        status: 409,
        currentStockQuantity: 1,
      },
    });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(skuUpdate).not.toHaveBeenCalled();
    expect(evaluateStockCycle).not.toHaveBeenCalled();
    expect(refreshPaymentLinks).not.toHaveBeenCalled();
  });

  it('records nothing for a count equal to the stock', async () => {
    await update({ stockQuantity: 4 });

    expect(executeRaw).not.toHaveBeenCalled();
    expect(skuUpdate).toHaveBeenCalledTimes(1);
  });

  it('stores a count when the stock is still the one the manager saw', async () => {
    await update({
      stockQuantity: 9,
      expectedStockQuantity: 4,
    });

    expect(skuUpdate).toHaveBeenCalledTimes(1);
  });

  it("refuses to change a retired product's SKU code with 409, checked under the lock", async () => {
    productFindUnique.mockResolvedValue({ deletedAt: NOW });

    await expect(update({ skuCode: 'CREW-BLUE-L' })).rejects.toThrow(
      ConflictException,
    );
    expect(productFindUnique).toHaveBeenCalledWith({
      where: { id: SKU.productId },
      select: { deletedAt: true },
    });
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      productFindUnique.mock.invocationCallOrder[0],
    );
    expect(skuUpdate).not.toHaveBeenCalled();
    expect(evaluateStockCycle).not.toHaveBeenCalled();
    expect(enqueueNotifications).not.toHaveBeenCalled();
  });

  it("lets a retired product's SKU change price and stock and repeat its own code", async () => {
    productFindUnique.mockResolvedValue({ deletedAt: NOW });

    await update({
      skuCode: SKU.skuCode,
      price: '21.00',
      stockQuantity: 2,
    });

    expect(productFindUnique).not.toHaveBeenCalled();
    expect(skuUpdate).toHaveBeenCalledWith({
      where: { id: SKU.id },
      data: {
        skuCode: SKU.skuCode,
        size: undefined,
        color: undefined,
        price: '21.00',
      },
    });
  });

  it('compares the requested code with the one read under the lock', async () => {
    // Renamed to CREW-BLUE-L and retired after the first read, before the lock.
    skuFindUniqueOrThrow.mockResolvedValue({ skuCode: 'CREW-BLUE-L' });
    productFindUnique.mockResolvedValue({ deletedAt: NOW });

    await expect(update({ skuCode: SKU.skuCode })).rejects.toThrow(
      ConflictException,
    );
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      skuFindUniqueOrThrow.mock.invocationCallOrder[0],
    );
    expect(skuUpdate).not.toHaveBeenCalled();
  });

  it("changes an unretired product's SKU code after checking the product", async () => {
    await update({ skuCode: 'CREW-BLUE-L' });

    expect(productFindUnique).toHaveBeenCalledTimes(1);
    expect(skuUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ skuCode: 'CREW-BLUE-L' }) as object,
      }),
    );
  });

  it('keeps an unknown SKU as 404 without evaluating a cycle', async () => {
    skuFindUnique.mockResolvedValue(null);

    await expect(update({ stockQuantity: 2 })).rejects.toThrow(
      NotFoundException,
    );
    expect(queryRaw).not.toHaveBeenCalled();
    expect(skuUpdate).not.toHaveBeenCalled();
    expect(evaluateStockCycle).not.toHaveBeenCalled();
    expect(enqueueNotifications).not.toHaveBeenCalled();
  });

  it('evaluates no cycle and enqueues nothing when the SKU update rolls back', async () => {
    const duplicate = prismaError('P2002');
    skuUpdate.mockRejectedValue(duplicate);

    await expect(update({ stockQuantity: 0 })).rejects.toBe(duplicate);
    expect(skuUpdate).toHaveBeenCalledTimes(1);
    expect(evaluateStockCycle).not.toHaveBeenCalled();
    expect(enqueueNotifications).not.toHaveBeenCalled();
  });

  it.each([{ price: '40.00' }, { stockQuantity: 0 }])(
    'refreshes the Payment Links of the product after storing %j',
    async (change) => {
      await update(change);

      expect(refreshPaymentLinks.mock.calls).toEqual([[SKU.productId]]);
      expect(skuUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        refreshPaymentLinks.mock.invocationCallOrder[0],
      );
    },
  );

  it('leaves the Payment Links alone when neither price nor stock is sent', async () => {
    await update({ color: 'Red' });

    expect(refreshPaymentLinks).not.toHaveBeenCalled();
  });
});
