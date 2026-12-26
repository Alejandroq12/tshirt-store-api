import { HttpStatus, RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { AbilitiesGuard } from '../authorization/guards/abilities.guard';
import { REQUIRED_ABILITIES } from '../authorization/required-abilities';
import { PaymentReviewsController } from './payment-reviews.controller';
import type { PaymentReviewsService } from './services/payment-reviews.service';

type MethodName = keyof Pick<
  PaymentReviewsController,
  | 'getPaymentReview'
  | 'listPaymentReviews'
  | 'retryPaymentReview'
  | 'settlePaymentReview'
>;

const paymentReviewId = '11111111-1111-4111-8111-111111111111';

const manager: SessionPrincipal = {
  id: '22222222-2222-4222-8222-222222222222',
  role: 'MANAGER',
  sessionId: '33333333-3333-4333-8333-333333333333',
};

const metadataFor = (key: string, method: MethodName): unknown =>
  Reflect.getMetadata(
    key,
    Object.getOwnPropertyDescriptor(PaymentReviewsController.prototype, method)
      ?.value as object,
  ) as unknown;

describe('PaymentReviewsController', () => {
  const reviews = {
    get: jest.fn(),
    list: jest.fn(),
    retry: jest.fn(),
    settle: jest.fn(),
  };
  const controller = new PaymentReviewsController(
    reviews as unknown as PaymentReviewsService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('answers with what the service returns', async () => {
    const query = { limit: 20, offset: 0 };
    reviews.list.mockResolvedValue('page');

    const settlement = { note: 'Refunded by hand' };
    reviews.get.mockResolvedValue('review');
    reviews.settle.mockResolvedValue('settled');

    await expect(controller.listPaymentReviews(query)).resolves.toBe('page');
    await expect(
      controller.getPaymentReview({ paymentReviewId }),
    ).resolves.toBe('review');

    await expect(
      controller.settlePaymentReview({ paymentReviewId }, settlement, manager),
    ).resolves.toBe('settled');

    expect(reviews.list).toHaveBeenCalledWith(query);
    expect(reviews.get).toHaveBeenCalledWith(paymentReviewId);
    expect(reviews.settle).toHaveBeenCalledWith(
      paymentReviewId,
      settlement,
      manager,
    );
  });

  it('accepts a retry without a body', async () => {
    reviews.retry.mockResolvedValue(undefined);

    await expect(
      controller.retryPaymentReview({ paymentReviewId }),
    ).resolves.toBeUndefined();

    expect(reviews.retry).toHaveBeenCalledWith(paymentReviewId);
    expect(metadataFor(HTTP_CODE_METADATA, 'retryPaymentReview')).toBe(
      HttpStatus.ACCEPTED,
    );
  });

  it('uses the payment reviews prefix', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PaymentReviewsController)).toBe(
      'payment-reviews',
    );
  });

  it.each([
    ['listPaymentReviews', '/', RequestMethod.GET, 'read'],
    ['getPaymentReview', ':paymentReviewId', RequestMethod.GET, 'read'],
    ['settlePaymentReview', ':paymentReviewId', RequestMethod.PATCH, 'update'],
    [
      'retryPaymentReview',
      ':paymentReviewId/retry',
      RequestMethod.POST,
      'update',
    ],
  ] as const)(
    'serves %s at its contract path, for managers only',
    (method, path, verb, action) => {
      expect(metadataFor(PATH_METADATA, method)).toBe(path);
      expect(metadataFor(METHOD_METADATA, method)).toBe(verb);
      expect(metadataFor(REQUIRED_ABILITIES, method)).toEqual([
        { action, subject: 'StripeWebhookEvent' },
      ]);
      expect(metadataFor(GUARDS_METADATA, method)).toContain(AbilitiesGuard);
    },
  );
});
