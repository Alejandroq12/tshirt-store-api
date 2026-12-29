import type { PrismaClient } from '@prisma/client';

import { seedSku } from './seed-sku';

const PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const SKU = {
  skuCode: 'CREW-M-BLACK',
  size: 'M',
  color: 'Black',
  price: '19.99',
  stockQuantity: 10,
};

describe('seedSku', () => {
  const $queryRaw = jest.fn();
  const findUnique = jest.fn();
  const create = jest.fn();
  const updateProduct = jest.fn();
  const transaction = {
    $queryRaw,
    productSku: { findUnique, create },
    product: { update: updateProduct },
  };
  const prisma = {
    $transaction: jest.fn((work: (tx: typeof transaction) => unknown) =>
      work(transaction),
    ),
  } as unknown as PrismaClient;

  beforeEach(() => {
    jest.clearAllMocks();
    $queryRaw.mockResolvedValue([{ id: PRODUCT_ID }]);
    findUnique.mockResolvedValue(null);
    create.mockResolvedValue({ id: 'sku' });
  });

  it('starts a new low-stock cycle when the new SKU restocks the product', async () => {
    $queryRaw
      .mockResolvedValueOnce([{ id: PRODUCT_ID }])
      .mockResolvedValueOnce([{ productId: PRODUCT_ID, total: 2n }])
      .mockResolvedValueOnce([{ productId: PRODUCT_ID, total: 12n }]);

    await expect(seedSku(prisma, PRODUCT_ID, SKU)).resolves.toBe('created');

    const [lock, before, after] = (
      $queryRaw.mock.calls as [{ sql: string }][]
    ).map(([query]) => query.sql);
    expect(lock).toContain('FOR UPDATE');
    expect(before).toContain('SUM(stock_quantity)');
    expect(after).toContain('SUM(stock_quantity)');
    expect(create).toHaveBeenCalledWith({
      data: {
        productId: PRODUCT_ID,
        ...SKU,
        stockMovements: {
          create: {
            reason: 'INITIAL',
            quantity: 10,
            stockAfter: 10,
            changedBy: null,
          },
        },
      },
      select: { id: true },
    });
    expect(updateProduct).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID },
      data: { lowStockCycle: { increment: 1 } },
      select: { id: true },
    });
    const [created] = create.mock.invocationCallOrder;
    expect($queryRaw.mock.invocationCallOrder[1]).toBeLessThan(created);
    expect($queryRaw.mock.invocationCallOrder[2]).toBeGreaterThan(created);
  });

  it('leaves an existing SKU, its price and its stock alone', async () => {
    findUnique.mockResolvedValue({ id: 'sku' });

    await expect(seedSku(prisma, PRODUCT_ID, SKU)).resolves.toBe('kept');

    expect(create).not.toHaveBeenCalled();
    expect(updateProduct).not.toHaveBeenCalled();
  });
});
