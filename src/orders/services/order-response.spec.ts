import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';

import { type OrderRecord, orderResponse } from './order-response';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const ORDER: OrderRecord = {
  id: 'order',
  clientId: 'client',
  status: OrderStatus.PENDING,
  paymentMethod: PaymentMethod.PAYMENT_INTENT,
  totalAmount: new Prisma.Decimal('40'),
  paymentLinkId: null,
  stripeCheckoutSessionId: 'cs_secret',
  stripePaymentIntentId: 'pi_secret',
  paidAt: null,
  cancelledAt: null,
  cancellationAlertDueAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
  items: [
    {
      id: 'item',
      orderId: 'order',
      productId: 'product',
      skuId: 'sku',
      productName: 'Classic Crew',
      skuCode: 'CREW-M',
      size: 'M',
      color: 'Blue',
      unitPrice: new Prisma.Decimal('20'),
      quantity: 2,
      lineTotal: new Prisma.Decimal('40'),
    },
  ],
  statusChanges: [],
};

describe('orderResponse', () => {
  it('returns amounts as strings and keeps the Stripe ids and the alert out', () => {
    expect(orderResponse(ORDER, 'USD')).toEqual({
      id: 'order',
      clientId: 'client',
      status: 'pending',
      paymentMethod: 'payment_intent',
      items: [
        {
          id: 'item',
          productId: 'product',
          skuId: 'sku',
          productName: 'Classic Crew',
          skuCode: 'CREW-M',
          size: 'M',
          color: 'Blue',
          unitPrice: '20.00',
          quantity: 2,
          lineTotal: '40.00',
        },
      ],
      totalAmount: '40.00',
      currency: 'USD',
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      paidAt: null,
      cancelledAt: null,
      statusHistory: [],
    });
  });

  it('says which side moved the order, never who', () => {
    const change = (status: OrderStatus, changedBy: string | null) => ({
      orderId: 'order',
      status,
      changedBy,
      changedAt: NOW,
    });

    const response = orderResponse(
      {
        ...ORDER,
        statusChanges: [
          change(OrderStatus.PENDING, 'client'),
          change(OrderStatus.PAID, null),
          change(OrderStatus.PROCESSING, 'manager-id'),
        ],
      },
      'USD',
    );

    expect(response.statusHistory).toEqual([
      { status: 'pending', at: NOW.toISOString(), by: 'client' },
      { status: 'paid', at: NOW.toISOString(), by: 'system' },
      { status: 'processing', at: NOW.toISOString(), by: 'manager' },
    ]);
    expect(JSON.stringify(response)).not.toContain('manager-id');
  });
});
