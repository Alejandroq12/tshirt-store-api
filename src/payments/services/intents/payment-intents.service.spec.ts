import {
  BadGatewayException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';

import type { SessionPrincipal } from '../../../auth/types/session-principal';
import type { EnvironmentVariables } from '../../../config/env.validation';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { StripeClient } from '../stripe.client';
import { PaymentIntentsService } from './payment-intents.service';

const SKU_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const CLIENT: SessionPrincipal = {
  id: '33333333-3333-4333-8333-333333333333',
  role: 'CLIENT',
  sessionId: '44444444-4444-4444-8444-444444444444',
};

const orderFixture = (overrides: Record<string, unknown> = {}) => ({
  id: ORDER_ID,
  status: OrderStatus.PENDING,
  paymentMethod: PaymentMethod.PAYMENT_INTENT,
  totalAmount: new Prisma.Decimal('39.98'),
  stripePaymentIntentId: null,
  items: [
    {
      skuId: SKU_ID,
      quantity: 2,
      sku: {
        stockQuantity: 5,
        product: { isActive: true, deletedAt: null },
      },
    },
  ],
  ...overrides,
});

describe('PaymentIntentsService', () => {
  const orderFindFirst = jest.fn();
  const orderUpdateMany = jest.fn();
  const orderFindUnique = jest.fn();
  const createPaymentIntent = jest.fn();
  const retrievePaymentIntent = jest.fn();
  const cancelPaymentIntent = jest.fn();
  const prisma = {
    order: {
      findFirst: orderFindFirst,
      updateMany: orderUpdateMany,
      findUnique: orderFindUnique,
    },
  } as unknown as PrismaService;
  const stripe = {
    createPaymentIntent,
    retrievePaymentIntent,
    cancelPaymentIntent,
  } as unknown as StripeClient;
  const service = new PaymentIntentsService(prisma, stripe, {
    get: () => 'USD',
  } as unknown as ConfigService<EnvironmentVariables, true>);

  beforeEach(() => {
    jest.clearAllMocks();
    orderFindFirst.mockResolvedValue(orderFixture());
    orderUpdateMany.mockResolvedValue({ count: 1 });
    orderFindUnique.mockResolvedValue({
      status: OrderStatus.PENDING,
      stripePaymentIntentId: 'pi_1',
    });
    cancelPaymentIntent.mockResolvedValue({ id: 'pi_1' });
    createPaymentIntent.mockResolvedValue({
      id: 'pi_1',
      client_secret: 'pi_1_secret_safe',
    });
    retrievePaymentIntent.mockResolvedValue({
      id: 'pi_1',
      status: 'requires_payment_method',
      client_secret: 'pi_1_secret_safe',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('hides an order that does not belong to the client', async () => {
    orderFindFirst.mockResolvedValue(null);

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      NotFoundException,
    );
    expect(orderFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ORDER_ID, clientId: CLIENT.id },
      }),
    );
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-pending order', { status: OrderStatus.PAID }],
    ['a Payment Link order', { paymentMethod: PaymentMethod.PAYMENT_LINK }],
    [
      'an inactive product',
      {
        items: [
          {
            skuId: SKU_ID,
            quantity: 2,
            sku: {
              stockQuantity: 5,
              product: { isActive: false, deletedAt: null },
            },
          },
        ],
      },
    ],
  ])('returns 409 for %s', async (_name, override) => {
    orderFindFirst.mockResolvedValue(orderFixture(override));

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      ConflictException,
    );
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  it('returns every insufficient line in the PaymentIntentConflict body', async () => {
    const otherSkuId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    orderFindFirst.mockResolvedValue(
      orderFixture({
        items: [
          {
            skuId: otherSkuId,
            quantity: 4,
            sku: {
              stockQuantity: 1,
              product: { isActive: true, deletedAt: null },
            },
          },
          {
            skuId: SKU_ID,
            quantity: 2,
            sku: {
              stockQuantity: 0,
              product: { isActive: true, deletedAt: null },
            },
          },
        ],
      }),
    );

    await expect(
      service.create({ orderId: ORDER_ID }, CLIENT),
    ).rejects.toMatchObject({
      problem: {
        type: 'about:blank',
        title: 'Conflict',
        status: 409,
        items: [
          {
            skuId: SKU_ID,
            requestedQuantity: 2,
            availableQuantity: 0,
          },
          {
            skuId: otherSkuId,
            requestedQuantity: 4,
            availableQuantity: 1,
          },
        ],
      },
    });
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  it('accepts a line whose stock exactly covers the requested quantity', async () => {
    orderFindFirst.mockResolvedValue(
      orderFixture({
        items: [
          {
            skuId: SKU_ID,
            quantity: 2,
            sku: {
              stockQuantity: 2,
              product: { isActive: true, deletedAt: null },
            },
          },
        ],
      }),
    );

    await expect(
      service.create({ orderId: ORDER_ID }, CLIENT),
    ).resolves.toMatchObject({ intent: { id: 'pi_1', orderId: ORDER_ID } });
    expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('lists only the lines that current stock cannot cover', async () => {
    const otherSkuId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    orderFindFirst.mockResolvedValue(
      orderFixture({
        items: [
          {
            skuId: otherSkuId,
            quantity: 1,
            sku: {
              stockQuantity: 9,
              product: { isActive: true, deletedAt: null },
            },
          },
          {
            skuId: SKU_ID,
            quantity: 3,
            sku: {
              stockQuantity: 2,
              product: { isActive: true, deletedAt: null },
            },
          },
        ],
      }),
    );

    await expect(
      service.create({ orderId: ORDER_ID }, CLIENT),
    ).rejects.toMatchObject({
      problem: {
        status: 409,
        items: [
          {
            skuId: SKU_ID,
            requestedQuantity: 3,
            availableQuantity: 2,
          },
        ],
      },
    });
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  it('carries no stock items on the 409 for a cancelled order', async () => {
    orderFindFirst.mockResolvedValue(
      orderFixture({
        status: OrderStatus.CANCELLED,
        items: [
          {
            skuId: SKU_ID,
            quantity: 2,
            sku: {
              stockQuantity: 0,
              product: { isActive: true, deletedAt: null },
            },
          },
        ],
      }),
    );

    const error = await service
      .create({ orderId: ORDER_ID }, CLIENT)
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).getResponse()).not.toHaveProperty(
      'items',
    );
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  it('creates one intent from the frozen total with order idempotency', async () => {
    const response = await service.create({ orderId: ORDER_ID }, CLIENT);

    expect(createPaymentIntent).toHaveBeenCalledWith(
      {
        amount: 3998,
        currency: 'usd',
        metadata: { orderId: ORDER_ID },
        payment_method_types: ['card'],
      },
      { idempotencyKey: ORDER_ID },
    );
    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        clientId: CLIENT.id,
        status: OrderStatus.PENDING,
        stripePaymentIntentId: null,
      },
      data: { stripePaymentIntentId: 'pi_1' },
    });
    expect(response).toEqual({
      intent: {
        id: 'pi_1',
        orderId: ORDER_ID,
        clientSecret: 'pi_1_secret_safe',
        amount: '39.98',
        currency: 'USD',
      },
      created: true,
    });
    expect(retrievePaymentIntent).not.toHaveBeenCalled();
  });

  describe('when the order already has an intent', () => {
    beforeEach(() => {
      orderFindFirst.mockResolvedValue(
        orderFixture({ stripePaymentIntentId: 'pi_1' }),
      );
    });

    it('returns the same one while it can still be paid', async () => {
      await expect(
        service.create({ orderId: ORDER_ID }, CLIENT),
      ).resolves.toEqual({
        intent: {
          id: 'pi_1',
          orderId: ORDER_ID,
          clientSecret: 'pi_1_secret_safe',
          amount: '39.98',
          currency: 'USD',
        },
        created: false,
      });
      expect(retrievePaymentIntent.mock.calls).toEqual([['pi_1']]);
      expect(createPaymentIntent).not.toHaveBeenCalled();
      expect(orderUpdateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['stock', { stockQuantity: 1 }],
      ['product', { product: { isActive: false, deletedAt: null } }],
    ])(
      'checks the %s before it returns the intent',
      async (_name, override) => {
        const [line] = orderFixture().items;
        orderFindFirst.mockResolvedValue(
          orderFixture({
            stripePaymentIntentId: 'pi_1',
            items: [{ ...line, sku: { ...line.sku, ...override } }],
          }),
        );

        await expect(
          service.create({ orderId: ORDER_ID }, CLIENT),
        ).rejects.toMatchObject({ status: 409 });
        expect(retrievePaymentIntent).not.toHaveBeenCalled();
      },
    );

    it.each(['processing', 'succeeded', 'a_new_status'])(
      'says that the payment is in progress when Stripe reports %s',
      async (status) => {
        retrievePaymentIntent.mockResolvedValue({
          id: 'pi_1',
          status,
          client_secret: 'pi_1_secret_safe',
        });

        await expect(
          service.create({ orderId: ORDER_ID }, CLIENT),
        ).rejects.toMatchObject({
          problem: {
            type: 'urn:tshirt-store:problem:payment-in-progress',
            title: 'Payment already in progress',
            status: 409,
          },
        });
        expect(createPaymentIntent).not.toHaveBeenCalled();
      },
    );

    describe('and Stripe cancelled it', () => {
      beforeEach(() => {
        retrievePaymentIntent.mockResolvedValue({
          id: 'pi_1',
          status: 'canceled',
          client_secret: 'pi_1_secret_safe',
        });
        createPaymentIntent.mockResolvedValue({
          id: 'pi_2',
          client_secret: 'pi_2_secret_safe',
        });
      });

      it('replaces it under a key of its own', async () => {
        await expect(
          service.create({ orderId: ORDER_ID }, CLIENT),
        ).resolves.toMatchObject({
          intent: { id: 'pi_2', clientSecret: 'pi_2_secret_safe' },
          created: true,
        });
        expect(createPaymentIntent.mock.calls).toEqual([
          [
            expect.objectContaining({ amount: 3998 }),
            { idempotencyKey: `${ORDER_ID}-pi_1` },
          ],
        ]);
        expect(orderUpdateMany).toHaveBeenCalledWith({
          where: {
            id: ORDER_ID,
            clientId: CLIENT.id,
            status: OrderStatus.PENDING,
            stripePaymentIntentId: 'pi_1',
          },
          data: { stripePaymentIntentId: 'pi_2' },
        });
      });

      it('cancels the new one when the order was cancelled meanwhile', async () => {
        orderUpdateMany.mockResolvedValue({ count: 0 });
        orderFindUnique.mockResolvedValue({
          status: OrderStatus.CANCELLED,
          stripePaymentIntentId: 'pi_1',
        });

        await expect(
          service.create({ orderId: ORDER_ID }, CLIENT),
        ).rejects.toThrow(ConflictException);
        expect(cancelPaymentIntent.mock.calls).toEqual([['pi_2']]);
      });
    });

    it('answers 502 without detail when Stripe does not return it', async () => {
      const logWarn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      retrievePaymentIntent.mockRejectedValue(
        new Error('provider secret detail'),
      );

      await expect(
        service.create({ orderId: ORDER_ID }, CLIENT),
      ).rejects.toThrow(BadGatewayException);
      expect(logWarn.mock.calls).toEqual([
        [
          { orderId: ORDER_ID, paymentIntentId: 'pi_1', error: 'Error' },
          'Stripe did not return the Payment Intent',
        ],
      ]);
      expect(createPaymentIntent).not.toHaveBeenCalled();
    });
  });

  it('turns a Payment Intent provider failure into a detail-free 502', async () => {
    const logWarn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    createPaymentIntent.mockRejectedValue(
      Object.assign(new Error('provider secret detail'), {
        type: 'StripeConnectionError',
      }),
    );

    const error = await service
      .create({ orderId: ORDER_ID }, CLIENT)
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect((error as BadGatewayException).getStatus()).toBe(502);
    expect(
      JSON.stringify((error as BadGatewayException).getResponse()),
    ).not.toContain('provider secret detail');
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      { orderId: ORDER_ID, error: 'Error', type: 'StripeConnectionError' },
      'Stripe did not create the Payment Intent',
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain(
      'provider secret detail',
    );
    logWarn.mockRestore();
  });

  it.each(['amount_too_small', 'amount_too_large'])(
    'says that the total cannot be charged when Stripe answers %s',
    async (code) => {
      createPaymentIntent.mockRejectedValue(
        Object.assign(new Error('provider secret detail'), { code }),
      );

      await expect(
        service.create({ orderId: ORDER_ID }, CLIENT),
      ).rejects.toMatchObject({
        problem: {
          type: 'urn:tshirt-store:problem:amount-not-chargeable',
          title: 'Amount cannot be charged',
          status: 409,
        },
      });
      expect(orderUpdateMany).not.toHaveBeenCalled();
    },
  );

  it('answers 502 and claims nothing when Stripe sends no client secret', async () => {
    createPaymentIntent.mockResolvedValue({ id: 'pi_1', client_secret: null });

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      BadGatewayException,
    );
    expect(orderUpdateMany).not.toHaveBeenCalled();
  });

  it('cancels the new intent at Stripe when the order was cancelled before the claim', async () => {
    orderUpdateMany.mockResolvedValue({ count: 0 });
    orderFindUnique.mockResolvedValue({
      status: OrderStatus.CANCELLED,
      stripePaymentIntentId: null,
    });

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      ConflictException,
    );
    expect(orderFindUnique).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      select: { status: true, stripePaymentIntentId: true },
    });
    expect(cancelPaymentIntent).toHaveBeenCalledWith('pi_1');
  });

  it('returns the intent that a concurrent request already gave the order', async () => {
    orderUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.create({ orderId: ORDER_ID }, CLIENT),
    ).resolves.toMatchObject({ intent: { id: 'pi_1' }, created: false });
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('refuses that intent when the order is no longer pending', async () => {
    orderUpdateMany.mockResolvedValue({ count: 0 });
    orderFindUnique.mockResolvedValue({
      status: OrderStatus.CANCELLED,
      stripePaymentIntentId: 'pi_1',
    });

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      ConflictException,
    );
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('cancels the new intent when the order holds another one', async () => {
    orderUpdateMany.mockResolvedValue({ count: 0 });
    orderFindUnique.mockResolvedValue({
      status: OrderStatus.PENDING,
      stripePaymentIntentId: 'pi_other',
    });

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      ConflictException,
    );
    expect(cancelPaymentIntent.mock.calls).toEqual([['pi_1']]);
  });

  it('still answers 409 and logs without detail when Stripe refuses to cancel the unclaimed intent', async () => {
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    orderUpdateMany.mockResolvedValue({ count: 0 });
    orderFindUnique.mockResolvedValue({
      status: OrderStatus.CANCELLED,
      stripePaymentIntentId: null,
    });
    cancelPaymentIntent.mockRejectedValue(
      new Error('provider secret detail pi_1_secret_safe'),
    );

    await expect(service.create({ orderId: ORDER_ID }, CLIENT)).rejects.toThrow(
      ConflictException,
    );
    expect(logError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logError.mock.calls)).not.toContain(
      'provider secret detail',
    );
  });
});
