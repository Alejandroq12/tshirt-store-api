import { BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';
import type Stripe from 'stripe';

import type { EnvironmentVariables } from '../../config/env.validation';
import type { StockCycleService } from '../../notifications/stock-cycle/stock-cycle.service';
import { StockLedgerService } from '../../notifications/stock-cycle/stock-ledger.service';
import type { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import type { PaymentRefundProducer } from '../../notifications/payment-refund/payment-refund.producer';
import type { ReviewAlertProducer } from '../../notifications/review-alert/review-alert.producer';
import type { PrismaService } from '../../prisma/prisma.service';
import { PaidStockService } from './settlement/paid-stock.service';
import { PaymentIntentSettlementService } from './settlement/payment-intent-settlement.service';
import { PaymentLinkSettlementService } from './settlement/payment-link-settlement.service';
import { StripeWebhookService } from './stripe-webhook.service';
import type { StripeClient } from './stripe.client';

const STORED_EVENT_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const CLIENT_ID = '33333333-3333-4333-8333-333333333333';
const LINK_ID = '44444444-4444-4444-8444-444444444444';
const PRODUCT_A_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PRODUCT_B_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SKU_A_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SKU_B_ID = '99999999-9999-4999-8999-999999999999';
const EVENT_TIME = 1_788_523_200;
const HOUR_MS = 60 * 60_000;

const configValues: Partial<Record<keyof EnvironmentVariables, string>> = {
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STORE_CURRENCY: 'USD',
};

const paymentIntentEvent = {
  id: 'evt_intent',
  type: 'payment_intent.succeeded',
  created: EVENT_TIME,
  data: {
    object: {
      id: 'pi_1',
      status: 'succeeded',
      amount_received: 4498,
      currency: 'usd',
      metadata: { orderId: ORDER_ID },
    },
  },
} as unknown as Stripe.PaymentIntentSucceededEvent;

const paymentIntentEventWith = (
  intent: Record<string, unknown>,
): Stripe.PaymentIntentSucceededEvent => ({
  ...paymentIntentEvent,
  data: { object: { ...paymentIntentEvent.data.object, ...intent } },
});

const checkoutEvent = {
  id: 'evt_checkout',
  type: 'checkout.session.completed',
  created: EVENT_TIME,
  data: {
    object: {
      id: 'cs_1',
      payment_link: 'plink_1',
      payment_status: 'paid',
      amount_total: 3998,
      currency: 'usd',
      customer_details: { email: 'client@example.com' },
      customer_email: null,
    },
  },
} as unknown as Stripe.CheckoutSessionCompletedEvent;

const checkoutEventWith = (
  session: Record<string, unknown>,
): Stripe.CheckoutSessionCompletedEvent => ({
  ...checkoutEvent,
  data: { object: { ...checkoutEvent.data.object, ...session } },
});

const inventory = [
  {
    id: SKU_A_ID,
    productId: PRODUCT_A_ID,
    skuCode: 'A-BLUE-M',
    size: 'M',
    color: 'Blue',
    price: new Prisma.Decimal('19.99'),
    stockQuantity: 5,
    product: { name: 'Shirt A', isActive: true, deletedAt: null },
  },
  {
    id: SKU_B_ID,
    productId: PRODUCT_B_ID,
    skuCode: 'B-WHITE-S',
    size: 'S',
    color: 'White',
    price: new Prisma.Decimal('5.00'),
    stockQuantity: 4,
    product: { name: 'Shirt B', isActive: true, deletedAt: null },
  },
];

const intentOrder = {
  id: ORDER_ID,
  clientId: CLIENT_ID,
  status: OrderStatus.PENDING,
  totalAmount: new Prisma.Decimal('44.98'),
  paymentMethod: PaymentMethod.PAYMENT_INTENT,
  stripePaymentIntentId: 'pi_1',
  paidAt: null,
  items: [
    { skuId: SKU_A_ID, productId: PRODUCT_A_ID, quantity: 2 },
    { skuId: SKU_B_ID, productId: PRODUCT_B_ID, quantity: 1 },
  ],
};

const storedEvent = (event: Stripe.Event, processedAt: Date | null = null) => ({
  id: STORED_EVENT_ID,
  stripeEventId: event.id,
  eventType: event.type,
  orderId: null,
  payload: event,
  processedAt,
  errorMessage: null,
  reviewRequiredAt: null as Date | null,
  createdAt: new Date(EVENT_TIME * 1000),
});

const prismaError = (code: string): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('database constraint failed', {
    code,
    clientVersion: '6.19.3',
  });

describe('StripeWebhookService', () => {
  const eventFindUniqueOutside = jest.fn();
  const eventCreate = jest.fn();
  const eventUpdateOutside = jest.fn();
  const eventFindUnique = jest.fn();
  const eventUpdate = jest.fn();
  const eventFindFirst = jest.fn();
  const orderFindUnique = jest.fn();
  const orderUpdateMany = jest.fn();
  const orderCreate = jest.fn();
  const paymentLinkFindUnique = jest.fn();
  const userFindFirst = jest.fn();
  const skuFindMany = jest.fn();
  const statusChangeCreate = jest.fn();
  const executeRaw = jest.fn();
  const cartItemDeleteMany = jest.fn();
  const queryRaw = jest.fn();
  const transaction = jest.fn();
  const constructEvent = jest.fn();
  const evaluateStockCycle = jest.fn();
  const enqueueNotifications = jest.fn();
  const enqueueRefunds = jest.fn();
  const enqueueReviewAlerts = jest.fn();
  let lockedCartItems: LockedCartFixture[];
  let productTotals: Array<Array<{ productId: string; total: bigint }>>;

  interface LockedCartFixture {
    id: string;
    skuId: string;
    quantity: number;
  }

  interface EventUpdateFixture {
    where: { id: string };
    data: {
      orderId: string;
      processedAt: unknown;
      errorMessage: null;
    };
  }

  const transactionClient = {
    stripeWebhookEvent: {
      findUnique: eventFindUnique,
      findFirst: eventFindFirst,
      update: eventUpdate,
    },
    order: {
      findUnique: orderFindUnique,
      updateMany: orderUpdateMany,
      create: orderCreate,
    },
    paymentLink: { findUnique: paymentLinkFindUnique },
    user: { findFirst: userFindFirst },
    productSku: { findMany: skuFindMany },
    cartItem: { deleteMany: cartItemDeleteMany },
    orderStatusChange: { create: statusChangeCreate },
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  };
  const prisma = {
    stripeWebhookEvent: {
      findUnique: eventFindUniqueOutside,
      create: eventCreate,
      updateMany: eventUpdateOutside,
    },
    $transaction: transaction,
  } as unknown as PrismaService;
  const stripe = { constructEvent } as unknown as StripeClient;
  const stockCycle = {
    evaluate: evaluateStockCycle,
  } as unknown as StockCycleService;
  const notifications = {
    enqueue: enqueueNotifications,
  } as unknown as StockNotificationProducer;
  const refunds = {
    enqueue: enqueueRefunds,
  } as unknown as PaymentRefundProducer;
  const reviewAlerts = {
    enqueue: enqueueReviewAlerts,
  } as unknown as ReviewAlertProducer;
  const rawWrites = (table: string): Prisma.Sql[] =>
    executeRaw.mock.calls
      .map(([query]: [Prisma.Sql]) => query)
      .filter((query) => query.strings.join('').includes(`UPDATE ${table}`));
  const ledger = new StockLedgerService(stockCycle);
  const paidStock = new PaidStockService(ledger);
  const config = {
    get: (key: keyof EnvironmentVariables) => configValues[key],
  } as unknown as ConfigService<EnvironmentVariables, true>;
  const service = new StripeWebhookService(
    prisma,
    stripe,
    new PaymentIntentSettlementService(paidStock, ledger, config),
    new PaymentLinkSettlementService(paidStock, ledger, config),
    notifications,
    refunds,
    reviewAlerts,
    config,
  );

  const setHoursSinceEvent = (hours: number) =>
    jest
      .spyOn(Date, 'now')
      .mockReturnValue(EVENT_TIME * 1000 + hours * HOUR_MS);

  const expectReview = (errorMessage: string) => {
    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderCreate).not.toHaveBeenCalled();
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(eventUpdate).not.toHaveBeenCalled();
    expect(eventUpdateOutside).toHaveBeenCalledTimes(1);
    expect(eventUpdateOutside).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID, processedAt: null, reviewRequiredAt: null },
      data: {
        reviewRequiredAt: expect.any(Date) as Date,
        reviewAlertSettledAt: null,
        errorMessage,
      },
    });
    expect(enqueueReviewAlerts.mock.calls).toEqual([[[STORED_EVENT_ID]]]);
    expect(enqueueRefunds).not.toHaveBeenCalled();
  };

  const expectPending = (errorMessage: string) => {
    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderCreate).not.toHaveBeenCalled();
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(eventUpdate).not.toHaveBeenCalled();
    expect(eventUpdateOutside).toHaveBeenCalledTimes(1);
    expect(eventUpdateOutside).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID, processedAt: null },
      data: { errorMessage },
    });
    expect(enqueueReviewAlerts).not.toHaveBeenCalled();
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    setHoursSinceEvent(1);
    lockedCartItems = [];
    productTotals = [];
    transaction.mockImplementation(
      (work: (client: Prisma.TransactionClient) => Promise<unknown>) =>
        work(transactionClient as unknown as Prisma.TransactionClient),
    );
    queryRaw.mockImplementation((query: Prisma.Sql) => {
      const text = query.strings.join('');
      if (text.includes('FROM cart_items')) {
        return Promise.resolve(lockedCartItems);
      }
      if (text.includes('GROUP BY product_id')) {
        return Promise.resolve(productTotals.shift() ?? []);
      }
      return Promise.resolve([]);
    });
    eventFindUniqueOutside.mockResolvedValue(null);
    eventCreate.mockResolvedValue({ id: STORED_EVENT_ID });
    eventFindUnique.mockResolvedValue(storedEvent(paymentIntentEvent));
    eventFindFirst.mockResolvedValue(null);
    eventUpdate.mockResolvedValue({ id: STORED_EVENT_ID });
    eventUpdateOutside.mockResolvedValue({ count: 1 });
    orderFindUnique.mockResolvedValue(intentOrder);
    orderUpdateMany.mockResolvedValue({ count: 1 });
    orderCreate.mockResolvedValue({ id: ORDER_ID });
    paymentLinkFindUnique.mockResolvedValue({
      id: LINK_ID,
      skuId: SKU_A_ID,
      quantity: 2,
      unitPrice: null,
      sku: { productId: PRODUCT_A_ID },
    });
    userFindFirst.mockResolvedValue({ id: CLIENT_ID });
    skuFindMany.mockResolvedValue(inventory);
    executeRaw.mockResolvedValue(2);
    cartItemDeleteMany.mockResolvedValue({ count: 1 });
    constructEvent.mockReturnValue(paymentIntentEvent);
    evaluateStockCycle.mockResolvedValue([]);
    enqueueNotifications.mockResolvedValue(undefined);
    enqueueRefunds.mockResolvedValue(undefined);
  });

  it('returns 400 for a missing or invalid signature without storing an event', async () => {
    await expect(service.receive(Buffer.from('{}'))).rejects.toThrow(
      BadRequestException,
    );

    constructEvent.mockImplementation(() => {
      throw new Error('invalid signature');
    });
    await expect(service.receive(Buffer.from('{}'), 'invalid')).rejects.toThrow(
      BadRequestException,
    );
    expect(eventCreate).not.toHaveBeenCalled();
  });

  it.each<[string, Buffer | undefined]>([
    ['an empty body', Buffer.alloc(0)],
    ['a missing body', undefined],
  ])('returns 400 for %s without verifying or storing', async (_name, body) => {
    await expect(service.receive(body, 'signature')).rejects.toThrow(
      BadRequestException,
    );

    expect(constructEvent).not.toHaveBeenCalled();
    expect(eventCreate).not.toHaveBeenCalled();
  });

  it('returns 400 for a verified event of an unsupported type without storing it', async () => {
    constructEvent.mockReturnValue({
      id: 'evt_customer',
      type: 'customer.created',
      created: EVENT_TIME,
      data: { object: {} },
    });

    await expect(
      service.receive(Buffer.from('{}'), 'signature'),
    ).rejects.toThrow(BadRequestException);

    expect(eventFindUniqueOutside).not.toHaveBeenCalled();
    expect(eventCreate).not.toHaveBeenCalled();
  });

  it('acknowledges an existing event without applying it again', async () => {
    eventFindUniqueOutside.mockResolvedValue({ id: STORED_EVENT_ID });
    const process = jest.spyOn(service, 'process');

    await expect(
      service.receive(Buffer.from('{}'), 'signature'),
    ).resolves.toBeUndefined();

    expect(eventCreate).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    process.mockRestore();
  });

  it('stores a verified event before starting business processing', async () => {
    const process = jest.spyOn(service, 'process').mockResolvedValue();

    await service.receive(Buffer.from('{"id":"evt_intent"}'), 'signature');

    expect(constructEvent).toHaveBeenCalledWith(
      Buffer.from('{"id":"evt_intent"}'),
      'signature',
      'whsec_test',
    );
    expect(eventCreate).toHaveBeenCalledWith({
      data: {
        stripeEventId: paymentIntentEvent.id,
        eventType: paymentIntentEvent.type,
        payload: paymentIntentEvent,
      },
      select: { id: true },
    });
    expect(eventCreate.mock.invocationCallOrder[0]).toBeLessThan(
      process.mock.invocationCallOrder[0],
    );
    process.mockRestore();
  });

  it('treats a concurrent duplicate insert as an acknowledged event', async () => {
    eventCreate.mockRejectedValue(prismaError('P2002'));
    const process = jest.spyOn(service, 'process');

    await expect(
      service.receive(Buffer.from('{}'), 'signature'),
    ).resolves.toBeUndefined();
    expect(process).not.toHaveBeenCalled();
    process.mockRestore();
  });

  it('does not acknowledge an event it could not store', async () => {
    const failure = new Error('database unavailable');
    eventCreate.mockRejectedValue(failure);
    const process = jest.spyOn(service, 'process');

    await expect(service.receive(Buffer.from('{}'), 'signature')).rejects.toBe(
      failure,
    );

    expect(process).not.toHaveBeenCalled();
    process.mockRestore();
  });

  it('acknowledges a stored event even when business processing fails', async () => {
    const process = jest
      .spyOn(service, 'process')
      .mockRejectedValue(new Error('Payment product is not active'));

    await expect(
      service.receive(Buffer.from('{}'), 'signature'),
    ).resolves.toBeUndefined();

    expect(eventCreate).toHaveBeenCalledTimes(1);
    expect(process).toHaveBeenCalledWith(STORED_EVENT_ID);
    process.mockRestore();
  });

  it('logs a stored event left for reconciliation by id, without the error message', async () => {
    const process = jest
      .spyOn(service, 'process')
      .mockRejectedValue(new Error('Invalid call with ana@example.com'));
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    await service.receive(Buffer.from('{}'), 'signature');
    const calls = [...warn.mock.calls];
    warn.mockRestore();
    process.mockRestore();

    expect(calls).toHaveLength(1);
    const [fields, message] = calls[0] as [object, string];
    expect(fields).toEqual({
      stripeEventId: paymentIntentEvent.id,
      eventType: paymentIntentEvent.type,
      storedEventId: STORED_EVENT_ID,
    });
    expect(message).toBe(
      'Stripe event stored but not processed; left for reconciliation',
    );
    expect(JSON.stringify(calls)).not.toContain('ana@example.com');
  });

  it('locks products and SKUs in ascending order and commits payment atomically', async () => {
    lockedCartItems = [
      { id: 'cart-a', skuId: SKU_A_ID, quantity: 5 },
      { id: 'cart-b', skuId: SKU_B_ID, quantity: 1 },
    ];

    await service.process(STORED_EVENT_ID);

    const sql = queryRaw.mock.calls.map(([query]: [Prisma.Sql]) => ({
      text: query.strings.join(''),
      values: query.values,
    }));
    expect(sql[0]?.text).toContain('stripe_webhook_events');
    expect(sql[0]?.values).toEqual([STORED_EVENT_ID]);
    expect(sql[1]?.text).toContain('ORDER BY id FOR UPDATE');
    expect(sql[1]?.values).toEqual([PRODUCT_B_ID, PRODUCT_A_ID]);
    expect(sql[2]?.text).toContain('ORDER BY id FOR UPDATE');
    expect(sql[2]?.values).toEqual([SKU_B_ID, SKU_A_ID]);
    const stockUpdates = rawWrites('product_skus');
    expect(stockUpdates).toHaveLength(1);
    expect(stockUpdates[0].values).toEqual([
      SKU_B_ID,
      -1,
      SKU_A_ID,
      -2,
      'SALE',
      ORDER_ID,
      null,
    ]);
    const cartUpdates = rawWrites('cart_items');
    expect(cartUpdates).toHaveLength(1);
    expect(cartUpdates[0].strings.join('')).toContain('updated_at = now()');
    expect(cartUpdates[0].values).toEqual(['cart-a', 3]);
    expect(cartItemDeleteMany).toHaveBeenCalledTimes(1);
    expect(cartItemDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['cart-b'] } },
    });
    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        stripePaymentIntentId: 'pi_1',
      },
      data: {
        status: OrderStatus.PAID,
        stripePaymentIntentId: 'pi_1',
        paidAt: new Date(EVENT_TIME * 1000),
      },
    });
    expect(statusChangeCreate.mock.calls).toEqual([
      [
        {
          data: {
            orderId: ORDER_ID,
            status: OrderStatus.PAID,
            changedBy: null,
            changedAt: new Date(EVENT_TIME * 1000),
          },
        },
      ],
    ]);
    const eventUpdateCalls = eventUpdate.mock.calls as unknown as Array<
      [EventUpdateFixture]
    >;
    const eventUpdateInput = eventUpdateCalls[0]?.[0];
    if (!eventUpdateInput) throw new Error('Missing event update call');
    expect(eventUpdateInput.where).toEqual({ id: STORED_EVENT_ID });
    expect(eventUpdateInput.data.orderId).toBe(ORDER_ID);
    expect(eventUpdateInput.data.processedAt).toBeInstanceOf(Date);
    expect(eventUpdateInput.data.errorMessage).toBeNull();
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  });

  it('evaluates aggregate stock in the webhook transaction and enqueues after commit', async () => {
    productTotals = [
      [
        { productId: PRODUCT_B_ID, total: BigInt(5) },
        { productId: PRODUCT_A_ID, total: BigInt(8) },
      ],
      [
        { productId: PRODUCT_B_ID, total: BigInt(2) },
        { productId: PRODUCT_A_ID, total: BigInt(7) },
      ],
    ];
    evaluateStockCycle
      .mockResolvedValueOnce(['notification-id'])
      .mockResolvedValueOnce([]);

    await service.process(STORED_EVENT_ID);

    expect(evaluateStockCycle).toHaveBeenNthCalledWith(
      1,
      transactionClient,
      PRODUCT_B_ID,
      5,
      2,
    );
    expect(evaluateStockCycle).toHaveBeenNthCalledWith(
      2,
      transactionClient,
      PRODUCT_A_ID,
      8,
      7,
    );
    expect(orderUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      evaluateStockCycle.mock.invocationCallOrder[0],
    );
    expect(eventUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueNotifications.mock.invocationCallOrder[0],
    );
    expect(enqueueNotifications).toHaveBeenCalledWith(['notification-id']);
  });

  it.each([
    OrderStatus.PAID,
    OrderStatus.PROCESSING,
    OrderStatus.SHIPPED,
    OrderStatus.CANCELLED,
  ])(
    'applies nothing again when a different event repeats the intent that paid a now %s order',
    async (status) => {
      const repeatedIntentEvent = {
        ...paymentIntentEvent,
        id: 'evt_intent_repeat',
      };
      eventFindUnique.mockResolvedValue(storedEvent(repeatedIntentEvent));
      orderFindUnique.mockResolvedValue({
        ...intentOrder,
        status,
        paidAt: new Date(EVENT_TIME * 1000),
      });
      lockedCartItems = [{ id: 'cart-a', skuId: SKU_A_ID, quantity: 5 }];

      await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

      expect(executeRaw).not.toHaveBeenCalled();
      expect(orderUpdateMany).not.toHaveBeenCalled();
      expect(rawWrites('cart_items')).toEqual([]);
      expect(cartItemDeleteMany).not.toHaveBeenCalled();
      expect(eventUpdate).toHaveBeenCalledWith({
        where: { id: STORED_EVENT_ID },
        data: {
          orderId: ORDER_ID,
          processedAt: expect.any(Date) as Date,
          errorMessage: null,
        },
      });
      expect(eventUpdateOutside).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Stripe.Event, unknown, string]>([
    [
      'an intent whose status is not succeeded',
      {
        ...paymentIntentEvent,
        data: {
          object: { ...paymentIntentEvent.data.object, status: 'processing' },
        },
      },
      intentOrder,
      'Payment Intent event is missing payment data',
    ],
    [
      'a pending order that holds a different intent',
      paymentIntentEvent,
      { ...intentOrder, stripePaymentIntentId: 'pi_other' },
      'Payment Intent order cannot be paid',
    ],
    [
      'an order that is paid by Payment Link',
      paymentIntentEvent,
      {
        ...intentOrder,
        status: OrderStatus.PAID,
        paymentMethod: PaymentMethod.PAYMENT_LINK,
        stripePaymentIntentId: null,
      },
      'Payment Intent order was not found',
    ],
    [
      'a paid order that holds a different intent',
      paymentIntentEvent,
      {
        ...intentOrder,
        status: OrderStatus.PAID,
        stripePaymentIntentId: 'pi_other',
        paidAt: new Date(EVENT_TIME * 1000),
      },
      'Payment Intent order cannot be paid',
    ],
    [
      'a cancelled order paid in another currency',
      paymentIntentEventWith({ currency: 'eur' }),
      { ...intentOrder, status: OrderStatus.CANCELLED },
      'Payment Intent currency is not the store currency',
    ],
    [
      'a cancelled order paid a different amount',
      paymentIntentEventWith({ amount_received: 4497 }),
      { ...intentOrder, status: OrderStatus.CANCELLED },
      'Payment Intent amount is not the order total',
    ],
    [
      'an intent paid in another currency',
      paymentIntentEventWith({ currency: 'eur' }),
      intentOrder,
      'Payment Intent currency is not the store currency',
    ],
    [
      'an intent that charged a different amount',
      paymentIntentEventWith({ amount_received: 4497 }),
      intentOrder,
      'Payment Intent amount is not the order total',
    ],
  ])(
    'sends the event to review at once for %s',
    async (_name, event, order, message) => {
      eventFindUnique.mockResolvedValue(storedEvent(event));
      orderFindUnique.mockResolvedValue(order);

      await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

      expectReview(message);
    },
  );

  it.each<[string, () => void, string]>([
    [
      'a pending order whose intent id is not stored yet',
      () =>
        orderFindUnique.mockResolvedValue({
          ...intentOrder,
          stripePaymentIntentId: null,
        }),
      'Payment Intent order cannot be paid',
    ],
    [
      'a cancelled order that never stored its intent id',
      () =>
        orderFindUnique.mockResolvedValue({
          ...intentOrder,
          status: OrderStatus.CANCELLED,
          stripePaymentIntentId: null,
        }),
      'Payment Intent order cannot be paid',
    ],
    [
      'a Payment Link buyer with no client account',
      () => {
        eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
        orderFindUnique.mockResolvedValue(null);
        userFindFirst.mockResolvedValue(null);
      },
      'Checkout Session cannot be matched locally',
    ],
    [
      'a Payment Link with no local row',
      () => {
        eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
        orderFindUnique.mockResolvedValue(null);
        paymentLinkFindUnique.mockResolvedValue(null);
      },
      'Checkout Session cannot be matched locally',
    ],
  ])(
    'retries %s until 24 hours after the event and then sends it to review',
    async (_name, arrange, message) => {
      arrange();

      setHoursSinceEvent(23.99);
      await expect(service.process(STORED_EVENT_ID)).rejects.toThrow(message);
      expectPending(message);

      eventUpdateOutside.mockClear();
      setHoursSinceEvent(24);
      await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();
      expectReview(message);
    },
  );

  it('keeps retrying a passing failure however old the event is', async () => {
    setHoursSinceEvent(24 * 30);
    transaction.mockRejectedValue(new Error('database unavailable'));

    await expect(service.process(STORED_EVENT_ID)).rejects.toThrow(
      'database unavailable',
    );

    expectPending('database unavailable');
  });

  it('logs one error line, with ids only, and alerts once for an event sent to review', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ currency: 'eur' })),
    );

    await service.process(STORED_EVENT_ID);
    // Another worker marked it first.
    eventUpdateOutside.mockResolvedValue({ count: 0 });
    await service.process(STORED_EVENT_ID);

    expect(error.mock.calls).toEqual([
      [
        { storedEventId: STORED_EVENT_ID, stripeEventId: 'evt_checkout' },
        'Stripe payment needs review',
      ],
    ]);
    expect(enqueueReviewAlerts.mock.calls).toEqual([[[STORED_EVENT_ID]]]);
  });

  it('does no business work on an event that is in review', async () => {
    eventFindUnique.mockResolvedValue({
      ...storedEvent(paymentIntentEvent),
      reviewRequiredAt: new Date(),
    });

    await service.process(STORED_EVENT_ID);

    expect(orderFindUnique).not.toHaveBeenCalled();
    expect(eventUpdate).not.toHaveBeenCalled();
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  });

  it('records a refund, moving no stock, for an intent paid after its order was cancelled', async () => {
    orderFindUnique.mockResolvedValue({
      ...intentOrder,
      status: OrderStatus.CANCELLED,
    });

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(rawWrites('cart_items')).toEqual([]);
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: ORDER_ID,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Payment Intent order was already cancelled; the payment is refunded',
        refundPaymentIntentId: 'pi_1',
      },
    });
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  });

  it('settles a repeated event of an order that was cancelled and refunded without a second refund', async () => {
    orderFindUnique.mockResolvedValue({
      ...intentOrder,
      status: OrderStatus.CANCELLED,
    });
    eventFindFirst.mockResolvedValue({ id: 'other-event' });

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(eventFindFirst).toHaveBeenCalledWith({
      where: { refundPaymentIntentId: 'pi_1' },
      select: { id: true },
    });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: ORDER_ID,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Payment Intent was already refunded; no second refund was recorded',
      },
    });
    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('rolls back when the order changed between read and update', async () => {
    orderUpdateMany.mockResolvedValue({ count: 0 });
    lockedCartItems = [{ id: 'cart-a', skuId: SKU_A_ID, quantity: 5 }];

    await expect(service.process(STORED_EVENT_ID)).rejects.toThrow(
      'Payment Intent order changed concurrently',
    );

    expect(
      queryRaw.mock.calls.some(([query]: [Prisma.Sql]) =>
        query.strings.join('').includes('FROM cart_items'),
      ),
    ).toBe(false);
    expect(rawWrites('cart_items')).toEqual([]);
    expect(cartItemDeleteMany).not.toHaveBeenCalled();
    expect(eventUpdate).not.toHaveBeenCalled();
    expect(eventUpdateOutside).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID, processedAt: null },
      data: { errorMessage: 'Payment Intent order changed concurrently' },
    });
    expect(enqueueNotifications).not.toHaveBeenCalled();
  });

  const expectCancelledForRefund = (reason: string) => {
    expect(executeRaw).not.toHaveBeenCalled();
    expect(rawWrites('cart_items')).toEqual([]);
    expect(cartItemDeleteMany).not.toHaveBeenCalled();
    expect(orderUpdateMany).toHaveBeenCalledTimes(1);
    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        stripePaymentIntentId: 'pi_1',
      },
      data: {
        status: OrderStatus.CANCELLED,
        cancelledAt: expect.any(Date) as Date,
      },
    });
    const [[{ data }]] = orderUpdateMany.mock.calls as [
      [{ data: { cancelledAt: Date } }],
    ];
    expect(statusChangeCreate.mock.calls).toEqual([
      [
        {
          data: {
            orderId: ORDER_ID,
            status: OrderStatus.CANCELLED,
            changedBy: null,
            changedAt: data.cancelledAt,
          },
        },
      ],
    ]);
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: ORDER_ID,
        processedAt: expect.any(Date) as Date,
        errorMessage: `${reason}; the order was cancelled and the payment is refunded`,
        refundPaymentIntentId: 'pi_1',
      },
    });
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  };

  it('cancels the order and records a refund, moving no stock, when any line lacks stock', async () => {
    skuFindMany.mockResolvedValue([
      inventory[0],
      { ...inventory[1], stockQuantity: 0 },
    ]);
    lockedCartItems = [{ id: 'cart-a', skuId: SKU_A_ID, quantity: 5 }];

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectCancelledForRefund(`Insufficient stock for SKU ${SKU_B_ID}`);
    expect(enqueueRefunds).toHaveBeenCalledWith([STORED_EVENT_ID]);
    expect(transaction.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueRefunds.mock.invocationCallOrder[0],
    );
  });

  it('sells exactly the last units of every line', async () => {
    skuFindMany.mockResolvedValue(
      inventory.map((sku) => ({
        ...sku,
        stockQuantity: intentOrder.items.find(({ skuId }) => skuId === sku.id)!
          .quantity,
      })),
    );

    await service.process(STORED_EVENT_ID);

    expect(rawWrites('product_skus')).toHaveLength(1);
    expect(enqueueRefunds.mock.calls).toEqual([[[]]]);
  });

  it('enqueues no refund for a payment that became an order', async () => {
    await service.process(STORED_EVENT_ID);

    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('enqueues no refund when the transaction fails', async () => {
    skuFindMany.mockResolvedValue([
      inventory[0],
      { ...inventory[1], stockQuantity: 0 },
    ]);
    eventUpdate.mockRejectedValue(new Error('database unavailable'));

    await expect(service.process(STORED_EVENT_ID)).rejects.toThrow(
      'database unavailable',
    );

    expect(enqueueRefunds).not.toHaveBeenCalled();
  });

  it.each([
    ['inactive', { isActive: false, deletedAt: null }],
    ['retired', { isActive: false, deletedAt: new Date(EVENT_TIME * 1000) }],
  ])(
    'cancels the order and records a refund when a product became %s after the intent',
    async (_state, lifecycle) => {
      skuFindMany.mockResolvedValue([
        inventory[0],
        { ...inventory[1], product: { ...inventory[1].product, ...lifecycle } },
      ]);

      await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

      expectCancelledForRefund('Payment product is not active');
    },
  );

  it('leaves the event pending when the order changed before it could be cancelled', async () => {
    skuFindMany.mockResolvedValue([
      inventory[0],
      { ...inventory[1], stockQuantity: 0 },
    ]);
    orderUpdateMany.mockResolvedValue({ count: 0 });

    await expect(service.process(STORED_EVENT_ID)).rejects.toThrow(
      'Payment Intent order changed concurrently',
    );

    expect(eventUpdate).not.toHaveBeenCalled();
    expect(eventUpdateOutside).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID, processedAt: null },
      data: { errorMessage: 'Payment Intent order changed concurrently' },
    });
  });

  it.each<[string, typeof inventory]>([
    ['a SKU missing from the inventory read', [inventory[0]]],
    [
      'a SKU that now belongs to another product',
      [inventory[0], { ...inventory[1], productId: PRODUCT_A_ID }],
    ],
  ])('decrements nothing for %s', async (_name, skus) => {
    skuFindMany.mockResolvedValue(skus);

    await expect(service.process(STORED_EVENT_ID)).rejects.toThrow(
      'Payment SKU was not found',
    );

    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(eventUpdate).not.toHaveBeenCalled();
    expect(eventUpdateOutside).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID, processedAt: null },
      data: { errorMessage: 'Payment SKU was not found' },
    });
  });

  it.each([
    ['keeps a positive remainder', 5, 'update', 3],
    ['deletes an exact remainder', 2, 'delete', 0],
    ['ignores a missing cart row', null, 'none', 0],
  ] as const)(
    '%s during Payment Intent cart reconciliation',
    async (_name, current, operation, remainder) => {
      lockedCartItems =
        current === null
          ? []
          : [{ id: 'cart-a', skuId: SKU_A_ID, quantity: current }];

      await service.process(STORED_EVENT_ID);

      const cartUpdates = rawWrites('cart_items');
      if (operation === 'update') {
        expect(cartUpdates).toHaveLength(1);
        expect(cartUpdates[0].values).toEqual(['cart-a', remainder]);
        expect(cartItemDeleteMany).not.toHaveBeenCalled();
      } else if (operation === 'delete') {
        expect(cartItemDeleteMany).toHaveBeenCalledWith({
          where: { id: { in: ['cart-a'] } },
        });
        expect(cartUpdates).toEqual([]);
      } else {
        expect(cartUpdates).toEqual([]);
        expect(cartItemDeleteMany).not.toHaveBeenCalled();
      }
    },
  );

  it('creates a paid Payment Link order without touching the cart', async () => {
    eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([inventory[0]]);

    await service.process(STORED_EVENT_ID);

    expect(userFindFirst).toHaveBeenCalledWith({
      where: { email: 'client@example.com', role: 'CLIENT' },
      select: { id: true },
    });
    expect(orderCreate).toHaveBeenCalledWith({
      data: {
        clientId: CLIENT_ID,
        status: OrderStatus.PAID,
        paymentMethod: PaymentMethod.PAYMENT_LINK,
        totalAmount: new Prisma.Decimal('39.98'),
        paymentLinkId: LINK_ID,
        stripeCheckoutSessionId: 'cs_1',
        paidAt: new Date(EVENT_TIME * 1000),
        items: {
          create: {
            skuId: SKU_A_ID,
            productId: PRODUCT_A_ID,
            productName: 'Shirt A',
            skuCode: 'A-BLUE-M',
            size: 'M',
            color: 'Blue',
            unitPrice: new Prisma.Decimal('19.99'),
            quantity: 2,
            lineTotal: new Prisma.Decimal('39.98'),
          },
        },
      },
      select: { id: true },
    });
    expect(statusChangeCreate.mock.calls).toEqual([
      [
        {
          data: {
            orderId: ORDER_ID,
            status: OrderStatus.PAID,
            changedBy: null,
            changedAt: new Date(EVENT_TIME * 1000),
          },
        },
      ],
    ]);
    expect(
      queryRaw.mock.calls.some(([query]: [Prisma.Sql]) =>
        query.strings.join('').includes('FROM cart_items'),
      ),
    ).toBe(false);
    expect(rawWrites('cart_items')).toEqual([]);
    expect(cartItemDeleteMany).not.toHaveBeenCalled();
    expect(orderCreate.mock.invocationCallOrder[0]).toBeLessThan(
      executeRaw.mock.invocationCallOrder[0],
    );
    expect(rawWrites('product_skus')[0].values).toEqual([
      SKU_A_ID,
      -2,
      'SALE',
      ORDER_ID,
      null,
    ]);
    expect(orderCreate.mock.invocationCallOrder[0]).toBeLessThan(
      evaluateStockCycle.mock.invocationCallOrder[0],
    );
  });

  it('records what Stripe charged when the SKU price moved after link creation', async () => {
    eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([
      { ...inventory[0], price: new Prisma.Decimal('30.00') },
    ]);

    await service.process(STORED_EVENT_ID);

    const [{ data }] = orderCreate.mock.calls[0] as [
      { data: { totalAmount: Prisma.Decimal; items: { create: unknown } } },
    ];

    expect(data.totalAmount).toEqual(new Prisma.Decimal('39.98'));
    expect(data.items.create).toMatchObject({
      unitPrice: new Prisma.Decimal('19.99'),
      lineTotal: new Prisma.Decimal('39.98'),
    });
  });

  it('sends a Checkout Session without a buyer email to review', async () => {
    const anonymousCheckoutEvent = {
      ...checkoutEvent,
      data: {
        object: {
          ...checkoutEvent.data.object,
          customer_details: { email: null },
          customer_email: null,
        },
      },
    } as unknown as Stripe.CheckoutSessionCompletedEvent;
    eventFindUnique.mockResolvedValue(storedEvent(anonymousCheckoutEvent));

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectReview('Checkout Session is missing payment data');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an unpaid session', { payment_status: 'unpaid' }],
    ['a session without a total', { amount_total: null }],
    ['a zero total', { amount_total: 0 }],
  ])('sends %s to review', async (_name, session) => {
    eventFindUnique.mockResolvedValue(storedEvent(checkoutEventWith(session)));
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([inventory[0]]);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectReview('Checkout Session is missing payment data');
  });

  it('settles a session that did not come from a Payment Link', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ payment_link: null })),
    );

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(paymentLinkFindUnique).not.toHaveBeenCalled();
    expect(orderCreate).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: null,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Checkout Session did not come from a Payment Link; no business action was applied',
      },
    });
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  });

  it('sends a session paid in another currency to review', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ currency: 'eur' })),
    );

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectReview('Checkout Session currency is not the store currency');
  });

  it('matches the buyer by the session email when Stripe sends no customer details', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(
        checkoutEventWith({
          customer_details: null,
          customer_email: 'Client@Example.com',
          payment_link: { id: 'plink_1' },
        }),
      ),
    );
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([inventory[0]]);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(paymentLinkFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripePaymentLinkId: 'plink_1' } }),
    );
    expect(userFindFirst).toHaveBeenCalledWith({
      where: { email: 'client@example.com', role: 'CLIENT' },
      select: { id: true },
    });
    const [{ data }] = orderCreate.mock.calls[0] as [
      { data: { clientId: string; paymentLinkId: string } },
    ];
    expect(data).toMatchObject({
      clientId: CLIENT_ID,
      paymentLinkId: LINK_ID,
      stripeCheckoutSessionId: 'cs_1',
    });
  });

  it('returns the existing order for a replayed session without charging stock again', async () => {
    eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
    orderFindUnique.mockResolvedValue({ id: ORDER_ID });

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(orderFindUnique).toHaveBeenCalledWith({
      where: { stripeCheckoutSessionId: 'cs_1' },
      select: { id: true },
    });
    expect(paymentLinkFindUnique).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderCreate).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: ORDER_ID,
        processedAt: expect.any(Date) as Date,
        errorMessage: null,
      },
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'out of stock',
      { stockQuantity: 1 },
      `Insufficient stock for SKU ${SKU_A_ID}`,
    ],
    [
      'inactive',
      { product: { ...inventory[0].product, isActive: false } },
      'Payment product is not active',
    ],
    [
      'retired',
      {
        product: {
          ...inventory[0].product,
          isActive: false,
          deletedAt: new Date(EVENT_TIME * 1000),
        },
      },
      'Payment product is not active',
    ],
  ])(
    'creates no order and records a refund of the session payment when the link SKU is %s',
    async (_state, change, message) => {
      eventFindUnique.mockResolvedValue(
        storedEvent(checkoutEventWith({ payment_intent: 'pi_link' })),
      );
      orderFindUnique.mockResolvedValue(null);
      skuFindMany.mockResolvedValue([{ ...inventory[0], ...change }]);

      await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

      expect(executeRaw).not.toHaveBeenCalled();
      expect(orderCreate).not.toHaveBeenCalled();
      expect(eventUpdate).toHaveBeenCalledWith({
        where: { id: STORED_EVENT_ID },
        data: {
          orderId: null,
          processedAt: expect.any(Date) as Date,
          errorMessage: `${message}; no order was created and the payment is refunded`,
          refundPaymentIntentId: 'pi_link',
        },
      });
      expect(eventUpdateOutside).not.toHaveBeenCalled();
    },
  );

  // The locks answer in the order the service takes them, so a check made
  // before the product lock would read the state from before the other event.
  const afterProductLock = (apply: () => void) => {
    const answer = queryRaw.getMockImplementation()!;
    queryRaw.mockImplementation((query: Prisma.Sql) => {
      if (query.strings.join('').includes('FROM products')) apply();
      return answer(query) as Promise<unknown>;
    });
  };

  it('settles a link sale whose payment another event refunded while this one waited for the lock', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ payment_intent: 'pi_link' })),
    );
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([inventory[0]]);
    afterProductLock(() =>
      eventFindFirst.mockResolvedValue({ id: 'other-event' }),
    );

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(eventFindFirst).toHaveBeenCalledWith({
      where: { refundPaymentIntentId: 'pi_link' },
      select: { id: true },
    });
    expect(orderCreate).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: null,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Checkout Session payment was already refunded; no order was created',
      },
    });
    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('refunds nothing when another event created the order of the last units while this one waited for the lock', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ payment_intent: 'pi_link' })),
    );
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([{ ...inventory[0], stockQuantity: 0 }]);
    afterProductLock(() => orderFindUnique.mockResolvedValue({ id: ORDER_ID }));

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(orderCreate).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: ORDER_ID,
        processedAt: expect.any(Date) as Date,
        errorMessage: null,
      },
    });
    expect(enqueueRefunds).toHaveBeenCalledWith([]);
  });

  it('takes the Payment Intent id from an expanded session object', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ payment_intent: { id: 'pi_expanded' } })),
    );
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([{ ...inventory[0], stockQuantity: 0 }]);

    await service.process(STORED_EVENT_ID);

    expect(eventUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          refundPaymentIntentId: 'pi_expanded',
        }) as object,
      }),
    );
  });

  it('sends an unservable link sale to review when the session names no Payment Intent', async () => {
    eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([{ ...inventory[0], stockQuantity: 0 }]);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectReview('Checkout Session has no Payment Intent to refund');
  });

  it.each<[string, () => void, string]>([
    [
      'a buyer with no client account',
      () => userFindFirst.mockResolvedValue(null),
      'Checkout Session cannot be matched locally',
    ],
    [
      'a total that does not divide into a whole unit price',
      () =>
        eventFindUnique.mockResolvedValue(
          storedEvent(
            checkoutEventWith({
              amount_total: 3999,
              payment_intent: 'pi_link',
            }),
          ),
        ),
      'Checkout Session total is not a whole unit price',
    ],
  ])(
    'refunds nothing for %s even when the SKU is out of stock',
    async (_name, arrange, message) => {
      eventFindUnique.mockResolvedValue(
        storedEvent(checkoutEventWith({ payment_intent: 'pi_link' })),
      );
      orderFindUnique.mockResolvedValue(null);
      skuFindMany.mockResolvedValue([{ ...inventory[0], stockQuantity: 0 }]);
      arrange();

      setHoursSinceEvent(24);

      await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

      expectReview(message);
    },
  );

  it('sends a total that does not divide into a whole unit price to review', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ amount_total: 3999 })),
    );
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([inventory[0]]);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectReview('Checkout Session total is not a whole unit price');
  });

  it('sends a total other than the one of the link to review, even when the SKU is out of stock', async () => {
    paymentLinkFindUnique.mockResolvedValue({
      id: LINK_ID,
      skuId: SKU_A_ID,
      quantity: 2,
      unitPrice: new Prisma.Decimal('20.00'),
      sku: { productId: PRODUCT_A_ID },
    });
    eventFindUnique.mockResolvedValue(
      storedEvent(checkoutEventWith({ payment_intent: 'pi_link' })),
    );
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([{ ...inventory[0], stockQuantity: 0 }]);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expectReview('Checkout Session total is not the total of the Payment Link');
  });

  it('serves a sale at the price of the link whatever the SKU costs now', async () => {
    paymentLinkFindUnique.mockResolvedValue({
      id: LINK_ID,
      skuId: SKU_A_ID,
      quantity: 2,
      unitPrice: new Prisma.Decimal('19.99'),
      sku: { productId: PRODUCT_A_ID },
    });
    eventFindUnique.mockResolvedValue(storedEvent(checkoutEvent));
    orderFindUnique.mockResolvedValue(null);
    skuFindMany.mockResolvedValue([
      { ...inventory[0], price: new Prisma.Decimal('40.00') },
    ]);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();

    expect(orderCreate).toHaveBeenCalledTimes(1);
  });

  it('settles a succeeded Payment Intent that matches no local order by id or by stored intent', async () => {
    const checkoutIntentEvent = {
      ...paymentIntentEvent,
      id: 'evt_intent_from_checkout',
      data: {
        object: {
          ...paymentIntentEvent.data.object,
          id: 'pi_from_checkout',
          metadata: {},
        },
      },
    } as unknown as Stripe.PaymentIntentSucceededEvent;
    eventFindUnique.mockResolvedValue(storedEvent(checkoutIntentEvent));
    orderFindUnique.mockResolvedValue(null);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();
    expect(orderFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { stripePaymentIntentId: 'pi_from_checkout' },
      }),
    );
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: null,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Payment Intent is not associated with a local order; no business action was applied',
      },
    });
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  });

  it('settles a succeeded Payment Intent whose metadata order id matches no local order', async () => {
    orderFindUnique.mockResolvedValue(null);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();
    expect(orderFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ORDER_ID } }),
    );
    expect(executeRaw).not.toHaveBeenCalled();
    expect(orderUpdateMany).not.toHaveBeenCalled();
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: null,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Payment Intent is not associated with a local order; no business action was applied',
      },
    });
    expect(eventUpdateOutside).not.toHaveBeenCalled();
  });

  it('matches a metadata order id that is not a UUID by the stored intent id', async () => {
    const foreignIntentEvent = {
      ...paymentIntentEvent,
      id: 'evt_intent_foreign',
      data: {
        object: {
          ...paymentIntentEvent.data.object,
          metadata: { orderId: 'ord_from_another_integration' },
        },
      },
    } as unknown as Stripe.PaymentIntentSucceededEvent;
    eventFindUnique.mockResolvedValue(storedEvent(foreignIntentEvent));
    orderFindUnique.mockResolvedValue(null);

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();
    expect(orderFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripePaymentIntentId: 'pi_1' } }),
    );
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: null,
        processedAt: expect.any(Date) as Date,
        errorMessage:
          'Payment Intent is not associated with a local order; no business action was applied',
      },
    });
  });

  it('settles the order found by stored intent id when the metadata carries no order id', async () => {
    const strippedIntentEvent = {
      ...paymentIntentEvent,
      id: 'evt_intent_stripped',
      data: {
        object: { ...paymentIntentEvent.data.object, metadata: {} },
      },
    } as unknown as Stripe.PaymentIntentSucceededEvent;
    eventFindUnique.mockResolvedValue(storedEvent(strippedIntentEvent));

    await expect(service.process(STORED_EVENT_ID)).resolves.toBeUndefined();
    expect(orderFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripePaymentIntentId: 'pi_1' } }),
    );
    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: {
        id: ORDER_ID,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.PAYMENT_INTENT,
        stripePaymentIntentId: 'pi_1',
      },
      data: {
        status: OrderStatus.PAID,
        stripePaymentIntentId: 'pi_1',
        paidAt: new Date(EVENT_TIME * 1000),
      },
    });
    expect(eventUpdate).toHaveBeenCalledWith({
      where: { id: STORED_EVENT_ID },
      data: {
        orderId: ORDER_ID,
        processedAt: expect.any(Date) as Date,
        errorMessage: null,
      },
    });
  });

  it('does no business work when a stored event is already processed', async () => {
    eventFindUnique.mockResolvedValue(
      storedEvent(paymentIntentEvent, new Date()),
    );

    await service.process(STORED_EVENT_ID);

    expect(orderFindUnique).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(eventUpdate).not.toHaveBeenCalled();
  });
});
