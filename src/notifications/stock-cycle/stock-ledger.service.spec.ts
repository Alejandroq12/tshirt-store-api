import { Prisma } from '@prisma/client';

import { initialStock, StockLedgerService } from './stock-ledger.service';

const PRODUCT_A_ID = 'b0000000-0000-4000-8000-000000000001';
const PRODUCT_B_ID = 'a0000000-0000-4000-8000-000000000002';
const SKU_A_ID = 'd0000000-0000-4000-8000-000000000001';
const SKU_B_ID = 'c0000000-0000-4000-8000-000000000002';
const ORDER_ID = 'e0000000-0000-4000-8000-000000000001';
const MANAGER_ID = 'f0000000-0000-4000-8000-000000000001';

describe('initialStock', () => {
  it('starts the history with the stock the SKU is created with', () => {
    expect(initialStock(12, MANAGER_ID)).toEqual({
      create: {
        reason: 'INITIAL',
        quantity: 12,
        stockAfter: 12,
        changedBy: MANAGER_ID,
      },
    });
  });

  it('writes no row for a SKU without stock', () => {
    expect(initialStock(0, MANAGER_ID)).toBeUndefined();
  });
});

describe('StockLedgerService', () => {
  const queryRaw = jest.fn();
  const executeRaw = jest.fn();
  const evaluate = jest.fn();
  const transaction = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  } as unknown as Prisma.TransactionClient;
  const ledger = new StockLedgerService({ evaluate });

  const sqlOf = (mock: jest.Mock, call: number) => {
    const [query] = mock.mock.calls[call] as [Prisma.Sql];
    return { text: query.strings.join(''), values: query.values };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    queryRaw.mockResolvedValue([]);
    executeRaw.mockResolvedValue(0);
    evaluate.mockResolvedValue([]);
  });

  it('locks products and then SKUs, each by ascending id', async () => {
    queryRaw
      .mockResolvedValueOnce([{ id: PRODUCT_B_ID }, { id: PRODUCT_A_ID }])
      .mockResolvedValueOnce([
        { id: SKU_B_ID, productId: PRODUCT_B_ID, stockQuantity: 4 },
        { id: SKU_A_ID, productId: PRODUCT_A_ID, stockQuantity: 9 },
      ]);

    const locked = await ledger.lock(
      transaction,
      [PRODUCT_A_ID, PRODUCT_B_ID, PRODUCT_A_ID],
      [SKU_A_ID, SKU_B_ID],
    );

    const products = sqlOf(queryRaw, 0);
    const skus = sqlOf(queryRaw, 1);
    expect(products.text).toContain('FROM products');
    expect(products.text).toContain('ORDER BY id FOR UPDATE');
    expect(products.values).toEqual([PRODUCT_B_ID, PRODUCT_A_ID]);
    expect(skus.text).toContain('FROM product_skus');
    expect(skus.text).toContain('ORDER BY id FOR UPDATE');
    expect(skus.values).toEqual([SKU_B_ID, SKU_A_ID]);
    expect(locked.productIds).toEqual(new Set([PRODUCT_A_ID, PRODUCT_B_ID]));
    expect(locked.skus.get(SKU_A_ID)).toEqual({
      id: SKU_A_ID,
      productId: PRODUCT_A_ID,
      stockQuantity: 9,
    });
  });

  it('locks nothing for an empty side', async () => {
    const locked = await ledger.lock(transaction, [], []);

    expect(queryRaw).not.toHaveBeenCalled();
    expect(locked.productIds.size).toBe(0);
    expect(locked.skus.size).toBe(0);
  });

  it('moves every SKU in one update that also sets updated_at', async () => {
    await ledger.move(
      transaction,
      [
        { skuId: SKU_A_ID, quantity: -2 },
        { skuId: SKU_B_ID, quantity: 3 },
        { skuId: SKU_A_ID, quantity: -1 },
      ],
      { reason: 'SALE', orderId: ORDER_ID },
    );

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const update = sqlOf(executeRaw, 0);
    expect(update.text).toContain('UPDATE product_skus');
    expect(update.text).toContain('updated_at = now()');
    expect(update.values).toEqual([
      SKU_B_ID,
      3,
      SKU_A_ID,
      -3,
      'SALE',
      ORDER_ID,
      null,
    ]);
  });

  it('records why the stock moved in the statement that moves it', async () => {
    await ledger.move(transaction, [{ skuId: SKU_A_ID, quantity: -2 }], {
      reason: 'SALE',
      orderId: ORDER_ID,
    });

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const statement = sqlOf(executeRaw, 0);
    expect(statement.text).toContain('UPDATE product_skus');
    expect(statement.text).toContain('INSERT INTO stock_movements');
    expect(statement.text).toContain('clock_timestamp()');
    expect(statement.values).toEqual([SKU_A_ID, -2, 'SALE', ORDER_ID, null]);
  });

  it('records the manager who counted the stock', async () => {
    await ledger.move(transaction, [{ skuId: SKU_A_ID, quantity: 4 }], {
      reason: 'COUNT',
      changedBy: MANAGER_ID,
    });

    expect(sqlOf(executeRaw, 0).values).toEqual([
      SKU_A_ID,
      4,
      'COUNT',
      null,
      MANAGER_ID,
    ]);
  });

  it('writes nothing when there is no change', async () => {
    await ledger.move(transaction, [], { reason: 'COUNT' });
    await ledger.move(transaction, [{ skuId: SKU_A_ID, quantity: 0 }], {
      reason: 'COUNT',
      changedBy: MANAGER_ID,
    });

    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('reads every total in one grouped query, a product without SKUs as zero', async () => {
    queryRaw.mockResolvedValueOnce([
      { productId: PRODUCT_A_ID, total: BigInt(12) },
    ]);

    const totals = await ledger.totals(transaction, [
      PRODUCT_A_ID,
      PRODUCT_B_ID,
    ]);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const query = sqlOf(queryRaw, 0);
    expect(query.text).toContain('GROUP BY product_id');
    expect(query.values).toEqual([PRODUCT_B_ID, PRODUCT_A_ID]);
    expect(totals).toEqual(
      new Map([
        [PRODUCT_B_ID, 0],
        [PRODUCT_A_ID, 12],
      ]),
    );
  });

  it('reads no totals for no products', async () => {
    await expect(ledger.totals(transaction, [])).resolves.toEqual(new Map());
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('measures each product before and after the change', async () => {
    queryRaw
      .mockResolvedValueOnce([
        { productId: PRODUCT_A_ID, total: BigInt(8) },
        { productId: PRODUCT_B_ID, total: BigInt(5) },
      ])
      .mockResolvedValueOnce([
        { productId: PRODUCT_A_ID, total: BigInt(2) },
        { productId: PRODUCT_B_ID, total: BigInt(7) },
      ]);
    const change = jest.fn().mockResolvedValue('changed');

    const measured = await ledger.measure(
      transaction,
      [PRODUCT_A_ID, PRODUCT_B_ID],
      change,
    );

    expect(measured).toEqual({
      result: 'changed',
      transitions: [
        { productId: PRODUCT_B_ID, totalBefore: 5, totalAfter: 7 },
        { productId: PRODUCT_A_ID, totalBefore: 8, totalAfter: 2 },
      ],
    });
    expect(change).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('evaluates each transition and collects the notifications', async () => {
    evaluate
      .mockResolvedValueOnce(['notification-b'])
      .mockResolvedValueOnce([]);

    await expect(
      ledger.evaluate(transaction, [
        { productId: PRODUCT_B_ID, totalBefore: 5, totalAfter: 2 },
        { productId: PRODUCT_A_ID, totalBefore: 8, totalAfter: 7 },
      ]),
    ).resolves.toEqual(['notification-b']);

    expect(evaluate).toHaveBeenNthCalledWith(
      1,
      transaction,
      PRODUCT_B_ID,
      5,
      2,
    );
    expect(evaluate).toHaveBeenNthCalledWith(
      2,
      transaction,
      PRODUCT_A_ID,
      8,
      7,
    );
  });
});
