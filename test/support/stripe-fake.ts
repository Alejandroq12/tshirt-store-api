import type { StripeClient } from '../../src/payments/services/stripe.client';
import { constructEvent } from './stripe-events';

// Every method of StripeClient as a mock, except the signature check, which is
// real. A method added to the client fails to compile until it is added here.
export const fakeStripe = () =>
  ({
    createPaymentLink: jest.fn(),
    setPaymentLinkActive: jest.fn(),
    createPaymentIntent: jest.fn(),
    retrievePaymentIntent: jest.fn(),
    cancelPaymentIntent: jest.fn(),
    refundPaymentIntent: jest.fn(),
    retrieveRefund: jest.fn(),
    isPaymentRefunded: jest.fn(),
    constructEvent,
  }) satisfies Record<keyof StripeClient, unknown>;
