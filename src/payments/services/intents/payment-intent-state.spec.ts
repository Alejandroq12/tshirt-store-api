import { paymentIntentState } from './payment-intent-state';

describe('paymentIntentState', () => {
  it.each([
    ['requires_payment_method', 'open'],
    ['requires_confirmation', 'open'],
    ['requires_action', 'open'],
    ['processing', 'taken'],
    ['requires_capture', 'taken'],
    ['succeeded', 'taken'],
    ['canceled', 'cancelled'],
  ] as const)('reads %s as %s', (status, state) => {
    expect(paymentIntentState(status)).toBe(state);
  });

  it('reads a status it does not know as taken', () => {
    expect(paymentIntentState('a_new_status')).toBe('taken');
  });
});
