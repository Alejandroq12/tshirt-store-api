import { RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';

import { AbilitiesGuard } from '../authorization/guards/abilities.guard';
import { REQUIRED_ABILITIES } from '../authorization/required-abilities';
import { PaymentReviewsController } from './payment-reviews.controller';
import type { PaymentReviewsService } from './services/payment-reviews.service';

type MethodName = keyof Pick<PaymentReviewsController, 'listPaymentReviews'>;

const metadataFor = (key: string, method: MethodName): unknown =>
  Reflect.getMetadata(
    key,
    Object.getOwnPropertyDescriptor(PaymentReviewsController.prototype, method)
      ?.value as object,
  ) as unknown;

describe('PaymentReviewsController', () => {
  const reviews = { list: jest.fn() };
  const controller = new PaymentReviewsController(
    reviews as unknown as PaymentReviewsService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('answers with what the service returns', async () => {
    const query = { limit: 20, offset: 0 };
    reviews.list.mockResolvedValue('page');

    await expect(controller.listPaymentReviews(query)).resolves.toBe('page');

    expect(reviews.list).toHaveBeenCalledWith(query);
  });

  it('uses the payment reviews prefix', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PaymentReviewsController)).toBe(
      'payment-reviews',
    );
  });

  it.each([['listPaymentReviews', '/', RequestMethod.GET, 'read']] as const)(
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
