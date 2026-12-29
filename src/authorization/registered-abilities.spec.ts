import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CartModule } from '../cart/cart.module';
import { ImagesModule } from '../images/images.module';
import { CancellationAlertProducer } from '../notifications/cancellation-alert/cancellation-alert.producer';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentLinkSyncProducer } from '../notifications/payment-link-sync/payment-link-sync.producer';
import { PaymentRefundProducer } from '../notifications/payment-refund/payment-refund.producer';
import { RefundEmailProducer } from '../notifications/refund-email/refund-email.producer';
import { ReviewAlertProducer } from '../notifications/review-alert/review-alert.producer';
import { ReconciliationProducer } from '../notifications/reconciliation/reconciliation.producer';
import { StockLedgerService } from '../notifications/stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from '../notifications/delivery/stock-notification.producer';
import { OrdersModule } from '../orders/orders.module';
import { PaymentReviewsModule } from '../payment-reviews/payment-reviews.module';
import { PaymentsModule } from '../payments/payments.module';
import { StripeClient } from '../payments/services/stripe.client';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsModule } from '../products/products.module';
import { S3StorageService } from '../storage/s3-storage.service';
import { SkusModule } from '../skus/skus.module';
import type { AppAction, AppSubjects } from './ability.types';
import { CaslAbilityFactory } from './casl-ability.factory';

const MANAGER: SessionPrincipal = {
  id: '11111111-1111-4111-8111-111111111111',
  role: 'MANAGER',
  sessionId: '22222222-2222-4222-8222-222222222222',
};

const CLIENT: SessionPrincipal = { ...MANAGER, role: 'CLIENT' };

@Global()
@Module({
  providers: [{ provide: ConfigService, useValue: { get: () => 'USD' } }],
  exports: [ConfigService],
})
class StubConfigModule {}

@Module({
  providers: [
    { provide: StockLedgerService, useValue: {} },
    { provide: StockNotificationProducer, useValue: {} },
    { provide: ReconciliationProducer, useValue: {} },
    { provide: PaymentLinkSyncProducer, useValue: {} },
    { provide: PaymentRefundProducer, useValue: {} },
    { provide: RefundEmailProducer, useValue: {} },
    { provide: ReviewAlertProducer, useValue: {} },
    { provide: CancellationAlertProducer, useValue: {} },
  ],
  exports: [
    StockLedgerService,
    StockNotificationProducer,
    ReconciliationProducer,
    PaymentLinkSyncProducer,
    PaymentRefundProducer,
    RefundEmailProducer,
    ReviewAlertProducer,
    CancellationAlertProducer,
  ],
})
class StubNotificationsModule {}

describe('the abilities each feature registers', () => {
  let abilities: CaslAbilityFactory;
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        StubConfigModule,
        ProductsModule,
        SkusModule,
        ImagesModule,
        CartModule,
        OrdersModule,
        PaymentsModule,
        PaymentReviewsModule,
      ],
    })
      .overrideModule(NotificationsModule)
      .useModule(StubNotificationsModule)
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(S3StorageService)
      .useValue({})
      .overrideProvider(StripeClient)
      .useValue({})
      .compile();

    await moduleRef.init();
    abilities = moduleRef.get(CaslAbilityFactory);
  });

  afterAll(() => moduleRef.close());

  const can = (
    user: SessionPrincipal,
    action: AppAction,
    subject: AppSubjects,
  ) => abilities.createForUser(user).can(action, subject);

  const MANAGER_ACTIONS: Array<[AppAction, AppSubjects]> = [
    ['create', 'Product'],
    ['update', 'Product'],
    ['create', 'ProductSku'],
    ['update', 'ProductSku'],
    ['read', 'StockMovement'],
    ['create', 'ProductImage'],
    ['read', 'Order'],
    ['create', 'PaymentLink'],
    ['read', 'PaymentLink'],
    ['update', 'PaymentLink'],
    ['read', 'StripeWebhookEvent'],
    ['update', 'StripeWebhookEvent'],
  ];
  const CLIENT_ACTIONS: Array<[AppAction, AppSubjects]> = [
    ['update', 'ProductLike'],
    ['manage', 'Cart'],
    ['create', 'Order'],
    ['list', 'Order'],
    ['create', 'PaymentIntent'],
  ];

  it.each(MANAGER_ACTIONS)('lets a manager %s a %s', (action, subject) => {
    expect(can(MANAGER, action, subject)).toBe(true);
  });

  it.each(MANAGER_ACTIONS)(
    'refuses a client who tries to %s a %s',
    (action, subject) => {
      expect(can(CLIENT, action, subject)).toBe(false);
    },
  );

  it.each(CLIENT_ACTIONS)('lets a client %s a %s', (action, subject) => {
    expect(can(CLIENT, action, subject)).toBe(true);
  });

  it.each(CLIENT_ACTIONS)(
    'refuses a manager who tries to %s a %s',
    (action, subject) => {
      expect(can(MANAGER, action, subject)).toBe(false);
    },
  );

  it('lets both roles update an order', () => {
    expect(can(MANAGER, 'update', 'Order')).toBe(true);
    expect(can(CLIENT, 'update', 'Order')).toBe(true);
  });

  it('grants a manager nothing beyond what a feature registered', () => {
    expect(can(MANAGER, 'delete', 'Product')).toBe(false);
    expect(can(MANAGER, 'delete', 'ProductSku')).toBe(false);
    expect(can(MANAGER, 'manage', 'Product')).toBe(false);
    expect(can(MANAGER, 'manage', 'all')).toBe(false);
    expect(can(MANAGER, 'update', 'ProductLike')).toBe(false);
    expect(can(MANAGER, 'manage', 'Cart')).toBe(false);
    expect(can(MANAGER, 'create', 'Order')).toBe(false);
    expect(abilities.createForUser(MANAGER).rules).toHaveLength(13);
  });

  it('grants a client nothing beyond what a feature registered', () => {
    expect(can(CLIENT, 'create', 'Product')).toBe(false);
    expect(can(CLIENT, 'update', 'Product')).toBe(false);
    expect(can(CLIENT, 'delete', 'ProductLike')).toBe(false);
    expect(can(CLIENT, 'manage', 'CartItem')).toBe(false);
    expect(can(CLIENT, 'read', 'Order')).toBe(false);
    expect(can(CLIENT, 'manage', 'all')).toBe(false);
    expect(abilities.createForUser(CLIENT).rules).toHaveLength(6);
  });

  it('builds a fresh ability per caller, so roles never leak between them', () => {
    expect(can(MANAGER, 'create', 'Product')).toBe(true);
    expect(can(CLIENT, 'create', 'Product')).toBe(false);
    expect(can(MANAGER, 'create', 'Product')).toBe(true);
  });
});
