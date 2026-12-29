import {
  BadGatewayException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import type { SessionPrincipal } from '../../../auth/types/session-principal';
import type { EnvironmentVariables } from '../../../config/env.validation';
import type { PaymentLinkSyncProducer } from '../../../notifications/payment-link-sync/payment-link-sync.producer';
import type { PrismaService } from '../../../prisma/prisma.service';
import { PaymentLinksService } from './payment-links.service';
import type { StripeClient } from '../stripe.client';

const SKU_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PRODUCT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LINK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NOW = new Date('2026-09-04T12:00:00.000Z');

const MANAGER: SessionPrincipal = {
  id: '11111111-1111-4111-8111-111111111111',
  role: 'MANAGER',
  sessionId: '22222222-2222-4222-8222-222222222222',
};

const skuFixture = (overrides: Record<string, unknown> = {}) => ({
  id: SKU_ID,
  skuCode: 'CREW-BLUE-M',
  size: 'M',
  color: 'Blue',
  price: new Prisma.Decimal('19.99'),
  product: {
    id: PRODUCT_ID,
    name: 'Classic Crew',
    isActive: true,
    deletedAt: null,
  },
  ...overrides,
});

describe('PaymentLinksService', () => {
  const skuFindUnique = jest.fn();
  const paymentLinkCreate = jest.fn();
  const paymentLinkFindMany = jest.fn();
  const paymentLinkCount = jest.fn();
  const paymentLinkUpdateMany = jest.fn();
  const paymentLinkFindUnique = jest.fn();
  const enqueueSync = jest.fn();
  const orderCreate = jest.fn();
  const createPaymentLink = jest.fn();
  const setPaymentLinkActive = jest.fn();
  const prisma = {
    productSku: { findUnique: skuFindUnique },
    paymentLink: {
      create: paymentLinkCreate,
      findMany: paymentLinkFindMany,
      count: paymentLinkCount,
      updateMany: paymentLinkUpdateMany,
      findUnique: paymentLinkFindUnique,
    },
    $transaction: (reads: Promise<unknown>[]) => Promise.all(reads),
    order: { create: orderCreate },
  } as unknown as PrismaService;
  const stripe = {
    createPaymentLink,
    setPaymentLinkActive,
  } as unknown as StripeClient;
  const sync = { enqueue: enqueueSync } as unknown as PaymentLinkSyncProducer;
  const service = new PaymentLinksService(prisma, stripe, sync, {
    get: () => 'USD',
  } as unknown as ConfigService<EnvironmentVariables, true>);

  beforeEach(() => {
    jest.clearAllMocks();
    skuFindUnique.mockResolvedValue(skuFixture());
    paymentLinkCreate.mockResolvedValue({
      id: LINK_ID,
      skuId: SKU_ID,
      quantity: 2,
      stripePaymentLinkId: 'plink_1',
      url: 'https://buy.stripe.com/test',
      createdBy: MANAGER.id,
      unitPrice: new Prisma.Decimal('19.99'),
      stripeActive: true,
      disabledAt: null,
      createdAt: NOW,
    });
    createPaymentLink.mockResolvedValue({
      id: 'plink_1',
      url: 'https://buy.stripe.com/test',
    });
    setPaymentLinkActive.mockResolvedValue({ id: 'plink_1', active: false });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns 404 without contacting Stripe when the SKU does not exist', async () => {
    skuFindUnique.mockResolvedValue(null);

    await expect(
      service.create({ skuId: SKU_ID, quantity: 2 }, MANAGER),
    ).rejects.toThrow(NotFoundException);
    expect(createPaymentLink).not.toHaveBeenCalled();
  });

  it.each([
    ['inactive', { isActive: false, deletedAt: null }],
    ['retired', { isActive: false, deletedAt: NOW }],
  ])('returns 409 for an %s parent product', async (_name, product) => {
    skuFindUnique.mockResolvedValue(skuFixture({ product }));

    await expect(
      service.create({ skuId: SKU_ID, quantity: 2 }, MANAGER),
    ).rejects.toThrow(ConflictException);
    expect(createPaymentLink).not.toHaveBeenCalled();
  });

  it('creates a fixed-quantity link from the database price without creating an order', async () => {
    const response = await service.create(
      { skuId: SKU_ID, quantity: 2 },
      MANAGER,
    );

    expect(createPaymentLink).toHaveBeenCalledWith({
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: { name: 'Classic Crew' },
            unit_amount: 1999,
          },
          quantity: 2,
        },
      ],
      metadata: { skuId: SKU_ID, quantity: '2' },
      payment_method_types: ['card'],
    });
    expect(paymentLinkCreate).toHaveBeenCalledWith({
      data: {
        skuId: SKU_ID,
        quantity: 2,
        unitPrice: new Prisma.Decimal('19.99'),
        stripePaymentLinkId: 'plink_1',
        url: 'https://buy.stripe.com/test',
        createdBy: MANAGER.id,
      },
    });
    expect(orderCreate).not.toHaveBeenCalled();
    expect(setPaymentLinkActive).not.toHaveBeenCalled();
    expect(response).toEqual({
      id: LINK_ID,
      skuId: SKU_ID,
      quantity: 2,
      unitPrice: '19.99',
      currency: 'USD',
      url: 'https://buy.stripe.com/test',
      active: true,
      disabledAt: null,
      createdAt: NOW.toISOString(),
    });
  });

  it('deactivates the Stripe link and rethrows the insert error when the local row is not written', async () => {
    const failure = new Error('database unavailable');
    paymentLinkCreate.mockRejectedValue(failure);

    await expect(
      service.create({ skuId: SKU_ID, quantity: 2 }, MANAGER),
    ).rejects.toBe(failure);
    expect(setPaymentLinkActive).toHaveBeenCalledTimes(1);
    expect(setPaymentLinkActive).toHaveBeenCalledWith('plink_1', false);
    expect(paymentLinkCreate.mock.invocationCallOrder[0]).toBeLessThan(
      setPaymentLinkActive.mock.invocationCallOrder[0],
    );
  });

  it('keeps the insert error and logs when the Stripe link cannot be deactivated', async () => {
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const failure = new Error('database unavailable');
    paymentLinkCreate.mockRejectedValue(failure);
    setPaymentLinkActive.mockRejectedValue(new Error('Stripe unavailable'));

    await expect(
      service.create({ skuId: SKU_ID, quantity: 2 }, MANAGER),
    ).rejects.toBe(failure);
    expect(setPaymentLinkActive).toHaveBeenCalledWith('plink_1', false);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      { stripePaymentLinkId: 'plink_1', error: 'Error' },
      'Payment Link has no local row and was not deactivated at Stripe',
    );
  });

  it.each(['amount_too_small', 'amount_too_large'])(
    'says that the total cannot be charged when Stripe answers %s',
    async (code) => {
      createPaymentLink.mockRejectedValue(
        Object.assign(new Error('provider secret detail'), { code }),
      );

      await expect(
        service.create({ skuId: SKU_ID, quantity: 2 }, MANAGER),
      ).rejects.toMatchObject({
        problem: {
          type: 'urn:tshirt-store:problem:amount-not-chargeable',
          title: 'Amount cannot be charged',
          status: 409,
        },
      });
      expect(paymentLinkCreate).not.toHaveBeenCalled();
    },
  );

  it('turns a Payment Link provider failure into a detail-free 502', async () => {
    const logWarn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    createPaymentLink.mockRejectedValue(
      Object.assign(new Error('Stripe failed with sk_test_private'), {
        type: 'StripeAPIError',
        requestId: 'req_link',
      }),
    );

    const error = await service
      .create({ skuId: SKU_ID, quantity: 2 }, MANAGER)
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect((error as BadGatewayException).getStatus()).toBe(502);
    expect(
      JSON.stringify((error as BadGatewayException).getResponse()),
    ).not.toContain('sk_test_private');
    expect(paymentLinkCreate).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      {
        skuId: SKU_ID,
        error: 'Error',
        type: 'StripeAPIError',
        requestId: 'req_link',
      },
      'Stripe did not create the Payment Link',
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('sk_test_private');
    logWarn.mockRestore();
  });

  it('returns a page of links, newest first, with at most 100 of them', async () => {
    const link = await (paymentLinkCreate() as Promise<{ id: string }>);
    paymentLinkFindMany.mockResolvedValue([link]);
    paymentLinkCount.mockResolvedValue(101);

    await expect(service.list({ limit: 500, offset: 1 })).resolves.toEqual({
      items: [expect.objectContaining({ id: LINK_ID, unitPrice: '19.99' })],
      pagination: { limit: 100, offset: 1, total: 101 },
    });
    expect(paymentLinkFindMany).toHaveBeenCalledWith({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 1,
      take: 100,
    });
  });

  describe('update', () => {
    beforeEach(async () => {
      paymentLinkUpdateMany.mockResolvedValue({ count: 1 });
      paymentLinkFindUnique.mockResolvedValue(await paymentLinkCreate());
    });

    it('switches a link off only if it is on, and syncs it', async () => {
      await expect(
        service.update(LINK_ID, { disabled: true }),
      ).resolves.toMatchObject({ id: LINK_ID });
      expect(paymentLinkUpdateMany).toHaveBeenCalledWith({
        where: { id: LINK_ID, disabledAt: null },
        data: { disabledAt: expect.any(Date) as Date },
      });
      expect(enqueueSync.mock.calls).toEqual([[[LINK_ID]]]);
    });

    it('switches a link on only if it is off, and syncs it', async () => {
      await service.update(LINK_ID, { disabled: false });

      expect(paymentLinkUpdateMany).toHaveBeenCalledWith({
        where: { id: LINK_ID, disabledAt: { not: null } },
        data: { disabledAt: null },
      });
      expect(enqueueSync.mock.calls).toEqual([[[LINK_ID]]]);
    });

    it('answers 404 for a link that does not exist', async () => {
      paymentLinkFindUnique.mockResolvedValue(null);

      await expect(service.update(LINK_ID, { disabled: true })).rejects.toThrow(
        NotFoundException,
      );
      expect(enqueueSync).not.toHaveBeenCalled();
    });
  });
});
