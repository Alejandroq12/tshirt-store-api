import type { Prisma } from '@prisma/client';

import { recordStatusChange } from './order-status-change';

describe('recordStatusChange', () => {
  it('writes the change through the transaction of the caller', async () => {
    const change = {
      orderId: 'order',
      status: 'SHIPPED' as const,
      changedBy: 'manager',
      changedAt: new Date('2026-12-29T12:00:00.000Z'),
    };
    const create = jest.fn().mockResolvedValue(change);
    const transaction = {
      orderStatusChange: { create },
    } as unknown as Prisma.TransactionClient;

    await expect(recordStatusChange(transaction, change)).resolves.toBe(change);

    expect(create.mock.calls).toEqual([[{ data: change }]]);
  });
});
