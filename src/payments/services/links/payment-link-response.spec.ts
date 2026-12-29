import { type PaymentLink, Prisma } from '@prisma/client';

import { paymentLinkResponse } from './payment-link-response';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const LINK: PaymentLink = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  skuId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  quantity: 2,
  unitPrice: new Prisma.Decimal('25'),
  stripePaymentLinkId: 'plink_1',
  url: 'https://buy.stripe.com/test',
  createdBy: '11111111-1111-4111-8111-111111111111',
  stripeActive: true,
  disabledAt: null,
  createdAt: NOW,
};

describe('paymentLinkResponse', () => {
  it('returns the price with two decimals and leaves the Stripe id out', () => {
    expect(paymentLinkResponse(LINK, 'USD')).toEqual({
      id: LINK.id,
      skuId: LINK.skuId,
      quantity: 2,
      unitPrice: '25.00',
      currency: 'USD',
      url: 'https://buy.stripe.com/test',
      active: true,
      disabledAt: null,
      createdAt: NOW.toISOString(),
    });
  });

  it('returns the state of a link that is off and has no stored price', () => {
    expect(
      paymentLinkResponse(
        { ...LINK, unitPrice: null, stripeActive: false, disabledAt: NOW },
        'USD',
      ),
    ).toMatchObject({
      unitPrice: null,
      active: false,
      disabledAt: NOW.toISOString(),
    });
  });

  it('returns a link as active until Stripe confirms that it is off', () => {
    expect(
      paymentLinkResponse({ ...LINK, disabledAt: NOW }, 'USD'),
    ).toMatchObject({ active: true, disabledAt: NOW.toISOString() });
  });
});
