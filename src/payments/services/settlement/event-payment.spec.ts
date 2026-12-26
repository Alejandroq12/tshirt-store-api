import { type PaidEvent, paymentOf, referencedId } from './event-payment';

const intentEvent = {
  type: 'payment_intent.succeeded',
  data: { object: { id: 'pi_1', amount_received: 4498, currency: 'usd' } },
} as PaidEvent;

const sessionEvent = (overrides: object = {}) =>
  ({
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_1',
        payment_intent: 'pi_2',
        amount_total: 5000,
        currency: 'usd',
        customer_details: { email: 'buyer@example.com' },
        customer_email: null,
        ...overrides,
      },
    },
  }) as PaidEvent;

describe('paymentOf', () => {
  it('reads the intent itself, which carries no email', () => {
    expect(paymentOf(intentEvent)).toEqual({
      paymentIntentId: 'pi_1',
      cents: 4498,
      currency: 'usd',
      email: null,
    });
  });

  it('reads the intent, the total and the buyer of a Checkout Session', () => {
    expect(paymentOf(sessionEvent())).toEqual({
      paymentIntentId: 'pi_2',
      cents: 5000,
      currency: 'usd',
      email: 'buyer@example.com',
    });
  });

  it('takes the session email when Stripe sends no customer details', () => {
    expect(
      paymentOf(
        sessionEvent({
          customer_details: null,
          customer_email: 'session@example.com',
        }),
      ).email,
    ).toBe('session@example.com');
  });
});

describe('referencedId', () => {
  it.each([
    ['an id', 'pi_1', 'pi_1'],
    ['an expanded object', { id: 'pi_1' }, 'pi_1'],
    ['nothing', null, null],
  ])('reads %s', (_case, value, id) => {
    expect(referencedId(value)).toBe(id);
  });
});
