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
  const aggregate = jest.fn();
  const updateProduct = jest.fn();
  const transaction = {
    $queryRaw,
    productSku: { findUnique, create, aggregate },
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
    aggregate
      .mockResolvedValueOnce({ _sum: { stockQuantity: 2 } })
      .mockResolvedValueOnce({ _sum: { stockQuantity: 12 } });

    await expect(seedSku(prisma, PRODUCT_ID, SKU)).resolves.toBe('created');

    const lock = ($queryRaw.mock.calls[0] as [{ sql: string }])[0];
    expect(lock.sql).toContain('FOR UPDATE');
    expect(create).toHaveBeenCalledWith({
      data: { productId: PRODUCT_ID, ...SKU },
      select: { id: true },
    });
    expect(updateProduct).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID },
      data: { lowStockCycle: { increment: 1 } },
      select: { id: true },
    });
    expect($queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      aggregate.mock.invocationCallOrder[0],
    );
  });

  it('leaves an existing SKU, its price and its stock alone', async () => {
    findUnique.mockResolvedValue({ id: 'sku' });

    await expect(seedSku(prisma, PRODUCT_ID, SKU)).resolves.toBe('kept');

    expect(create).not.toHaveBeenCalled();
    expect(updateProduct).not.toHaveBeenCalled();
  });
});
