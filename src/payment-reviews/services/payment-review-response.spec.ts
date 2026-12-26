import {
  isInReview,
  paymentReviewResponse,
  type StoredReview,
} from './payment-review-response';

const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const LINKED_ORDER_ID = '33333333-3333-4333-8333-333333333333';
const OPENED_AT = new Date('2026-08-26T15:00:00.000Z');
const SETTLED_AT = new Date('2026-08-26T16:30:00.000Z');

const intentPayload = (overrides: object = {}) => ({
  type: 'payment_intent.succeeded',
  data: {
    object: {
      id: 'pi_1',
      amount_received: 3998,
      currency: 'usd',
      metadata: { orderId: ORDER_ID },
      ...overrides,
    },
  },
});

const review = (overrides: Partial<StoredReview> = {}): StoredReview => ({
  id: '11111111-1111-4111-8111-111111111111',
  stripeEventId: 'evt_1',
  orderId: null,
  payload: intentPayload(),
  errorMessage: 'Payment Intent amount is not the order total',
  reviewRequiredAt: OPENED_AT,
  reviewSettledAt: null,
  reviewNote: null,
  ...overrides,
});

describe('paymentReviewResponse', () => {
  it('describes a cart payment, whose event names the order and no email', () => {
    expect(paymentReviewResponse(review(), 'USD')).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'open',
      reason: 'Payment Intent amount is not the order total',
      stripeEventId: 'evt_1',
      stripePaymentIntentId: 'pi_1',
      orderId: ORDER_ID,
      buyerEmail: null,
      amount: '39.98',
      openedAt: '2026-08-26T15:00:00.000Z',
      settledAt: null,
      note: null,
    });
  });

  it('describes a Payment Link sale, which has a buyer and no order', () => {
    const payload = {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_1',
          payment_intent: 'pi_2',
          amount_total: 5000,
          currency: 'usd',
          customer_details: { email: 'buyer@example.com' },
          metadata: { skuId: 'sku', quantity: '2' },
        },
      },
    };

    expect(paymentReviewResponse(review({ payload }), 'USD')).toMatchObject({
      stripePaymentIntentId: 'pi_2',
      orderId: null,
      buyerEmail: 'buyer@example.com',
      amount: '50.00',
    });
  });

  it('says when a review was settled and what the manager wrote', () => {
    expect(
      paymentReviewResponse(
        review({ reviewSettledAt: SETTLED_AT, reviewNote: 'Refunded by hand' }),
        'USD',
      ),
    ).toMatchObject({
      status: 'settled',
      openedAt: '2026-08-26T15:00:00.000Z',
      settledAt: '2026-08-26T16:30:00.000Z',
      note: 'Refunded by hand',
    });
  });

  it('prefers the order the event is linked to', () => {
    expect(
      paymentReviewResponse(review({ orderId: LINKED_ORDER_ID }), 'USD')
        .orderId,
    ).toBe(LINKED_ORDER_ID);
  });

  it.each([
    ['another currency', { amount_received: 500, currency: 'jpy' }],
    ['no amount', { amount_received: null }],
  ])('leaves the amount out for %s', (_case, overrides) => {
    expect(
      paymentReviewResponse(
        review({ payload: intentPayload(overrides) }),
        'USD',
      ).amount,
    ).toBeNull();
  });
});

describe('isInReview', () => {
  it.each([
    ['a payment in review', review(), true],
    ['an event that is not in review', { reviewRequiredAt: null }, false],
    ['an event that does not exist', null, false],
  ])('answers for %s', (_case, event, expected) => {
    expect(isInReview(event)).toBe(expected);
  });
});
