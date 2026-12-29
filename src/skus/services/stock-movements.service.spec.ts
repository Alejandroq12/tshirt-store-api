import { NotFoundException } from '@nestjs/common';

import type { PrismaService } from '../../prisma/prisma.service';
import { StockMovementsService } from './stock-movements.service';

const SKU_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW = new Date('2026-12-29T12:00:00.000Z');

describe('StockMovementsService', () => {
  const findUnique = jest.fn();
  const findMany = jest.fn();
  const count = jest.fn();
  const service = new StockMovementsService({
    productSku: { findUnique },
    stockMovement: { findMany, count },
    $transaction: (work: Promise<unknown>[]) => Promise.all(work),
  } as unknown as PrismaService);

  beforeEach(() => {
    jest.resetAllMocks();
    findUnique.mockResolvedValue({ id: SKU_ID });
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
  });

  it('returns the changes of one SKU, newest first', async () => {
    findMany.mockResolvedValue([
      {
        id: 'movement',
        skuId: SKU_ID,
        reason: 'SALE',
        quantity: -2,
        stockAfter: 8,
        orderId: ORDER_ID,
        changedBy: null,
        createdAt: NOW,
      },
    ]);
    count.mockResolvedValue(3);

    await expect(
      service.list(SKU_ID, { limit: 1, offset: 2 }),
    ).resolves.toEqual({
      items: [
        {
          id: 'movement',
          reason: 'sale',
          quantity: -2,
          stockAfter: 8,
          orderId: ORDER_ID,
          changedBy: null,
          createdAt: NOW.toISOString(),
        },
      ],
      pagination: { limit: 1, offset: 2, total: 3 },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: { skuId: SKU_ID },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 2,
      take: 1,
    });
    expect(count).toHaveBeenCalledWith({ where: { skuId: SKU_ID } });
  });

  it('returns at most 100 changes', async () => {
    const page = await service.list(SKU_ID, { limit: 500, offset: 0 });

    expect(page.pagination.limit).toBe(100);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100 }),
    );
  });

  it('answers 404 for a SKU that does not exist', async () => {
    findUnique.mockResolvedValue(null);

    await expect(
      service.list(SKU_ID, { limit: 20, offset: 0 }),
    ).rejects.toThrow(NotFoundException);
  });
});
