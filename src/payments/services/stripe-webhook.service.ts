import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type Stripe from 'stripe';

import type { EnvironmentVariables } from '../../config/env.validation';
import { StockNotificationProducer } from '../../notifications/delivery/stock-notification.producer';
import { PaymentRefundProducer } from '../../notifications/payment-refund/payment-refund.producer';
import { ReviewAlertProducer } from '../../notifications/review-alert/review-alert.producer';
import { isUniqueViolation } from '../../prisma/prisma-errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  isDueForReview,
  PaymentReviewFailure,
} from './settlement/payment-failures';
import { PaymentIntentSettlementService } from './settlement/payment-intent-settlement.service';
import { PaymentLinkSettlementService } from './settlement/payment-link-settlement.service';
import { StripeClient } from './stripe.client';

type SupportedStripeEvent =
  Stripe.CheckoutSessionCompletedEvent | Stripe.PaymentIntentSucceededEvent;

const isSupportedEvent = (event: Stripe.Event): event is SupportedStripeEvent =>
  event.type === 'checkout.session.completed' ||
  event.type === 'payment_intent.succeeded';

@Injectable()
export class StripeWebhookService {
  private readonly logger = new Logger(StripeWebhookService.name);
  private readonly webhookSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
    private readonly intents: PaymentIntentSettlementService,
    private readonly links: PaymentLinkSettlementService,
    private readonly notifications: StockNotificationProducer,
    private readonly refunds: PaymentRefundProducer,
    private readonly reviewAlerts: ReviewAlertProducer,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.webhookSecret = config.get('STRIPE_WEBHOOK_SECRET', { infer: true });
  }

  async receive(rawBody?: Buffer, signature?: string): Promise<void> {
    if (!rawBody || rawBody.length === 0 || !signature) {
      throw new BadRequestException();
    }

    let event: Stripe.Event;
    try {
      event = this.stripe.constructEvent(
        rawBody,
        signature,
        this.webhookSecret,
      );
    } catch {
      throw new BadRequestException();
    }

    if (!isSupportedEvent(event)) throw new BadRequestException();

    const storedEventId = await this.store(event);
    if (storedEventId === null) return;

    // Stripe already has its 204 coming; the stored event is retried by the
    // reconciliation scan. Log by id only: the reason is on the stored row,
    // and an error message may quote a database call.
    try {
      await this.process(storedEventId);
    } catch {
      this.logger.warn(
        {
          stripeEventId: event.id,
          eventType: event.type,
          storedEventId,
        },
        'Stripe event stored but not processed; left for reconciliation',
      );
    }
  }

  // Answers null when the event was already stored, so a repeat is acknowledged
  // without processing it again.
  private async store(event: SupportedStripeEvent): Promise<string | null> {
    const existing = await this.prisma.stripeWebhookEvent.findUnique({
      where: { stripeEventId: event.id },
      select: { id: true },
    });
    if (existing) return null;

    try {
      const stored = await this.prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          eventType: event.type,
          payload: event as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return stored.id;
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async process(storedEventId: string): Promise<void> {
    let committed: { notificationIds: string[]; refundEventIds: string[] };
    let received: SupportedStripeEvent | undefined;

    try {
      committed = await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw(
          Prisma.sql`SELECT id FROM stripe_webhook_events WHERE id = ${storedEventId}::uuid FOR UPDATE`,
        );

        const stored = await transaction.stripeWebhookEvent.findUnique({
          where: { id: storedEventId },
        });
        if (!stored || stored.processedAt || stored.reviewRequiredAt) {
          return { notificationIds: [], refundEventIds: [] };
        }

        const event = stored.payload as unknown as SupportedStripeEvent;
        received = event;
        const processed =
          event.type === 'payment_intent.succeeded'
            ? await this.intents.settle(transaction, event)
            : await this.links.settle(transaction, event);

        await transaction.stripeWebhookEvent.update({
          where: { id: stored.id },
          data: {
            orderId: processed.orderId,
            processedAt: new Date(),
            errorMessage: processed.reason ?? null,
            ...(processed.refundPaymentIntentId
              ? { refundPaymentIntentId: processed.refundPaymentIntentId }
              : {}),
          },
        });

        return {
          notificationIds: processed.notificationIds,
          refundEventIds: processed.refundPaymentIntentId ? [stored.id] : [],
        };
      });
    } catch (error) {
      if (
        error instanceof PaymentReviewFailure &&
        received &&
        isDueForReview(error, received)
      ) {
        await this.sendToReview(storedEventId, received.id, error.message);
        return;
      }
      await this.prisma.stripeWebhookEvent
        .updateMany({
          where: { id: storedEventId, processedAt: null },
          data: {
            errorMessage:
              error instanceof Error ? error.message : String(error),
          },
        })
        .catch(() => undefined);
      throw error;
    }

    await this.notifications.enqueue(committed.notificationIds);
    // After the commit, so Stripe is never called while row locks are held.
    await this.refunds.enqueue(committed.refundEventIds);
  }

  // Ends the attempt without an error, so neither the webhook nor the queue
  // reports or retries it. Whoever marks it writes the log line and alerts the
  // managers, once. An event a person handed back starts a new alert.
  private async sendToReview(
    storedEventId: string,
    stripeEventId: string,
    reason: string,
  ): Promise<void> {
    const { count } = await this.prisma.stripeWebhookEvent.updateMany({
      where: { id: storedEventId, processedAt: null, reviewRequiredAt: null },
      data: {
        reviewRequiredAt: new Date(),
        reviewAlertSettledAt: null,
        errorMessage: reason,
      },
    });
    if (count === 1) {
      this.logger.error(
        { storedEventId, stripeEventId },
        'Stripe payment needs review',
      );
      await this.reviewAlerts.enqueue([storedEventId]);
    }
  }
}
