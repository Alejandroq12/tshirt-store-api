import { RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { IS_PUBLIC } from '../auth/decorators/public.decorator';
import { REQUIRED_ABILITIES } from '../authorization/required-abilities';
import { AbilitiesGuard } from '../authorization/guards/abilities.guard';
import { RATE_LIMIT } from '../security/rate-limits';
import { PaymentIntentsController } from './payment-intents.controller';
import { PaymentLinksController } from './payment-links.controller';
import type { PaymentIntentsService } from './services/intents/payment-intents.service';
import type { PaymentLinksService } from './services/links/payment-links.service';
import { StripeWebhookController } from './stripe-webhook.controller';
import type { StripeWebhookService } from './services/stripe-webhook.service';

const methodTarget = (controller: object, method: string): object => {
  const target = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(controller) as object,
    method,
  )?.value as object | undefined;

  if (!target) throw new Error(`Missing controller method: ${method}`);
  return target;
};

describe('payment controllers', () => {
  const paymentLinks = {
    create: jest.fn(),
    list: jest.fn(),
    update: jest.fn(),
  };
  const paymentIntents = { create: jest.fn() };
  const webhooks = { receive: jest.fn() };
  const setStatus = jest.fn();
  const response = { status: setStatus } as unknown as Response;
  const links = new PaymentLinksController(
    paymentLinks as unknown as PaymentLinksService,
  );
  const intents = new PaymentIntentsController(
    paymentIntents as unknown as PaymentIntentsService,
  );
  const webhook = new StripeWebhookController(
    webhooks as unknown as StripeWebhookService,
  );
  const user: SessionPrincipal = {
    id: '11111111-1111-4111-8111-111111111111',
    role: 'CLIENT',
    sessionId: '22222222-2222-4222-8222-222222222222',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('delegates Payment Link and Payment Intent creation', async () => {
    const linkInput = {
      skuId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      quantity: 2,
    };
    const intentInput = {
      orderId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    };

    paymentIntents.create.mockResolvedValue({ intent: {}, created: true });

    await links.createPaymentLink(linkInput, user);
    await intents.createPaymentIntent(intentInput, user, response);

    expect(paymentLinks.create).toHaveBeenCalledWith(linkInput, user);
    expect(paymentIntents.create).toHaveBeenCalledWith(intentInput, user);
  });

  it.each([
    ['201 for a new Payment Intent', true, 201],
    ['200 for the one the order already has', false, 200],
  ])('answers %s', async (_name, created, status) => {
    const intent = { id: 'pi_1' };
    paymentIntents.create.mockResolvedValue({ intent, created });

    await expect(
      intents.createPaymentIntent({ orderId: 'order' }, user, response),
    ).resolves.toBe(intent);
    expect(setStatus.mock.calls).toEqual([[status]]);
  });

  it('routes both creation operations at the contract paths', () => {
    const linkTarget = methodTarget(links, 'createPaymentLink');
    const intentTarget = methodTarget(intents, 'createPaymentIntent');

    expect(Reflect.getMetadata(PATH_METADATA, PaymentLinksController)).toBe(
      'payment-links',
    );
    expect(Reflect.getMetadata(PATH_METADATA, linkTarget)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, linkTarget)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(PATH_METADATA, PaymentIntentsController)).toBe(
      'payment-intents',
    );
    expect(Reflect.getMetadata(PATH_METADATA, intentTarget)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, intentTarget)).toBe(
      RequestMethod.POST,
    );
  });

  // The ability first: a caller who may not pay is refused without a count.
  it('limits the two operations that ask Stripe for a payment', () => {
    for (const target of [
      methodTarget(links, 'createPaymentLink'),
      methodTarget(intents, 'createPaymentIntent'),
    ]) {
      expect(Reflect.getMetadata(RATE_LIMIT, target)).toBe('payment');
      expect(Reflect.getMetadata(GUARDS_METADATA, target)).toEqual([
        AbilitiesGuard,
        ThrottlerGuard,
      ]);
    }
  });

  it('requires the PaymentLink ability on manager link creation', () => {
    const linkTarget = methodTarget(links, 'createPaymentLink');

    expect(Reflect.getMetadata(REQUIRED_ABILITIES, linkTarget)).toEqual([
      { action: 'create', subject: 'PaymentLink' },
    ]);
    expect(Reflect.getMetadata(GUARDS_METADATA, linkTarget)).toContain(
      AbilitiesGuard,
    );
  });

  it('lists the links for managers only', async () => {
    const page = { items: [], pagination: { limit: 20, offset: 0, total: 0 } };
    paymentLinks.list.mockResolvedValue(page);
    const target = methodTarget(links, 'listPaymentLinks');

    await expect(
      links.listPaymentLinks({ limit: 20, offset: 0 }),
    ).resolves.toBe(page);
    expect(paymentLinks.list).toHaveBeenCalledWith({ limit: 20, offset: 0 });
    expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(
      RequestMethod.GET,
    );
    expect(Reflect.getMetadata(REQUIRED_ABILITIES, target)).toEqual([
      { action: 'read', subject: 'PaymentLink' },
    ]);
  });

  it('switches a link off and on for managers only', async () => {
    const link = { id: 'link' };
    paymentLinks.update.mockResolvedValue(link);
    const target = methodTarget(links, 'updatePaymentLink');

    await expect(
      links.updatePaymentLink({ paymentLinkId: 'link' }, { disabled: true }),
    ).resolves.toBe(link);
    expect(paymentLinks.update).toHaveBeenCalledWith('link', {
      disabled: true,
    });
    expect(Reflect.getMetadata(PATH_METADATA, target)).toBe(':paymentLinkId');
    expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(
      RequestMethod.PATCH,
    );
    expect(Reflect.getMetadata(REQUIRED_ABILITIES, target)).toEqual([
      { action: 'update', subject: 'PaymentLink' },
    ]);
  });

  // The guard runs before the ValidationPipe, so a manager gets 403 even for
  // a body that would fail validation.
  it('requires the PaymentIntent ability on client intent creation', () => {
    const intentTarget = methodTarget(intents, 'createPaymentIntent');

    expect(Reflect.getMetadata(REQUIRED_ABILITIES, intentTarget)).toEqual([
      { action: 'create', subject: 'PaymentIntent' },
    ]);
    expect(Reflect.getMetadata(GUARDS_METADATA, intentTarget)).toContain(
      AbilitiesGuard,
    );
  });

  it('passes the raw body and signature to the public webhook', async () => {
    const rawBody = Buffer.from('{"id":"evt_1"}');
    const request = { rawBody };

    await webhook.receiveStripeWebhook(request as never, 'signature');

    expect(webhooks.receive).toHaveBeenCalledWith(rawBody, 'signature');
  });

  it('exposes the webhook at its public 204 route', () => {
    const target = methodTarget(webhook, 'receiveStripeWebhook');

    expect(Reflect.getMetadata(PATH_METADATA, StripeWebhookController)).toBe(
      'webhooks/stripe',
    );
    expect(Reflect.getMetadata(PATH_METADATA, target)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(204);
    expect(Reflect.getMetadata(IS_PUBLIC, target)).toBe(true);
    expect(Reflect.getMetadata(REQUIRED_ABILITIES, target)).toBeUndefined();
  });
});
