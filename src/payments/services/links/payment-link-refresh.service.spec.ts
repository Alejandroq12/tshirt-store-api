import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { PaymentLinkSyncProducer } from '../../../notifications/payment-link-sync/payment-link-sync.producer';
import type { PrismaService } from '../../../prisma/prisma.service';
import { PaymentLinkRefreshService } from './payment-link-refresh.service';

const PRODUCT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const storedLink = (id: string, stripeActive: boolean, price: string) => ({
  id,
  stripeActive,
  quantity: 2,
  unitPrice: new Prisma.Decimal('25.00'),
  disabledAt: null,
  sku: {
    price: new Prisma.Decimal(price),
    stockQuantity: 5,
    product: { isActive: true, deletedAt: null },
  },
});

describe('PaymentLinkRefreshService', () => {
  const findMany = jest.fn();
  const enqueue = jest.fn();
  const service = new PaymentLinkRefreshService(
    { paymentLink: { findMany } } as unknown as PrismaService,
    { enqueue } as unknown as PaymentLinkSyncProducer,
  );

  beforeEach(() => {
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enqueues only the links whose state must change', async () => {
    findMany.mockResolvedValue([
      storedLink('turn-off', true, '40.00'),
      storedLink('stay-off', false, '40.00'),
      storedLink('turn-on', false, '25.00'),
      storedLink('stay-on', true, '25.00'),
    ]);

    await service.refresh(PRODUCT_ID);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { sku: { productId: PRODUCT_ID } } }),
    );
    expect(enqueue.mock.calls).toEqual([[['turn-off', 'turn-on']]]);
  });

  it('logs a failure instead of rejecting', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    findMany.mockRejectedValue(new Error('database unavailable'));

    await expect(service.refresh(PRODUCT_ID)).resolves.toBeUndefined();

    expect(warn.mock.calls).toEqual([
      [
        { productId: PRODUCT_ID, error: 'Error' },
        'Payment Links of a changed product were not refreshed',
      ],
    ]);
  });
});
