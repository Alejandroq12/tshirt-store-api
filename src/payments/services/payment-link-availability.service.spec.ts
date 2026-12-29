import { Prisma } from '@prisma/client';

import type { PrismaService } from '../../prisma/prisma.service';
import {
  isPaymentLinkLive,
  PaymentLinkAvailabilityService,
} from './payment-link-availability.service';

const LINK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

interface LinkState {
  quantity?: number;
  stockQuantity?: number;
  isActive?: boolean;
  deletedAt?: Date | null;
  unitPrice?: string | null;
  price?: string;
  disabledAt?: Date | null;
}

const link = ({
  quantity = 2,
  stockQuantity = 5,
  isActive = true,
  deletedAt = null,
  unitPrice = '25.00',
  price = '25.00',
  disabledAt = null,
}: LinkState = {}) => ({
  quantity,
  disabledAt,
  unitPrice: unitPrice === null ? null : new Prisma.Decimal(unitPrice),
  sku: {
    price: new Prisma.Decimal(price),
    stockQuantity,
    product: { isActive, deletedAt },
  },
});

const sqlText = (query: Prisma.Sql) => query.strings.join(' ');

describe('isPaymentLinkLive', () => {
  it('is live while the product is active and the stock covers the quantity', () => {
    expect(isPaymentLinkLive(link())).toBe(true);
    expect(isPaymentLinkLive(link({ quantity: 5, stockQuantity: 5 }))).toBe(
      true,
    );
  });

  it('is not live for an inactive product', () => {
    expect(isPaymentLinkLive(link({ isActive: false }))).toBe(false);
  });

  it('is not live for a retired product', () => {
    expect(isPaymentLinkLive(link({ deletedAt: new Date() }))).toBe(false);
  });

  it('is not live when the stock is below the quantity', () => {
    expect(isPaymentLinkLive(link({ quantity: 3, stockQuantity: 2 }))).toBe(
      false,
    );
    expect(isPaymentLinkLive(link({ stockQuantity: 0 }))).toBe(false);
  });

  it.each(['25.01', '24.99'])(
    'is not live once its SKU costs %s instead',
    (price) => {
      expect(isPaymentLinkLive(link({ price }))).toBe(false);
    },
  );

  it('is not live while a manager has it switched off', () => {
    expect(isPaymentLinkLive(link({ disabledAt: new Date() }))).toBe(false);
  });

  it('is live at any price when the link has none stored', () => {
    expect(isPaymentLinkLive(link({ unitPrice: null, price: '40.00' }))).toBe(
      true,
    );
  });
});

describe('PaymentLinkAvailabilityService', () => {
  const queryRaw = jest.fn();
  const service = new PaymentLinkAvailabilityService({
    $queryRaw: queryRaw,
  } as unknown as PrismaService);

  beforeEach(() => {
    jest.clearAllMocks();
    queryRaw.mockResolvedValue([{ id: LINK_ID }]);
  });

  it('selects the first page of links whose stored state differs from the rule', async () => {
    await expect(service.outOfSyncPage(null, 100)).resolves.toEqual([
      { id: LINK_ID },
    ]);

    const [query] = queryRaw.mock.calls[0] as [Prisma.Sql];
    const text = sqlText(query);
    expect(text).toContain('FROM payment_links link');
    expect(text).toContain('link.stripe_active <> (');
    expect(text).toContain('link.disabled_at IS NULL');
    expect(text).toContain('product.is_active');
    expect(text).toContain('product.deleted_at IS NULL');
    expect(text).toContain('sku.stock_quantity >= link.quantity');
    expect(text).toContain(
      '(link.unit_price IS NULL OR link.unit_price = sku.price)',
    );
    expect(text).toContain('ORDER BY link.id');
    expect(text).toContain('FOR UPDATE OF link SKIP LOCKED');
    expect(text).not.toContain('AND link.id >');
    expect(query.values).toEqual([100]);
  });

  it('continues after the last id of the previous page', async () => {
    await service.outOfSyncPage(LINK_ID, 100);

    const [query] = queryRaw.mock.calls[0] as [Prisma.Sql];
    expect(sqlText(query)).toContain('AND link.id >');
    expect(query.values).toEqual([LINK_ID, 100]);
  });
});
