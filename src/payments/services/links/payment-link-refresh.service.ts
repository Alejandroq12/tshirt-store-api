import { Injectable, Logger } from '@nestjs/common';

import { providerErrorLog } from '../../../logging/provider-error';
import { PaymentLinkSyncProducer } from '../../../notifications/payment-link-sync/payment-link-sync.producer';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  isPaymentLinkLive,
  PAYMENT_LINK_AVAILABILITY_SELECT,
} from '../payment-link-availability.service';

@Injectable()
export class PaymentLinkRefreshService {
  private readonly logger = new Logger(PaymentLinkRefreshService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: PaymentLinkSyncProducer,
  ) {}

  // Enqueues the links of a product that must change at Stripe, without waiting
  // for the scan. It runs after the change is stored and never rejects: a
  // failure here cannot undo that change, and the scan finds the same links.
  async refresh(productId: string): Promise<void> {
    try {
      const links = await this.prisma.paymentLink.findMany({
        where: { sku: { productId } },
        select: {
          id: true,
          stripeActive: true,
          ...PAYMENT_LINK_AVAILABILITY_SELECT,
        },
      });
      await this.sync.enqueue(
        links
          .filter((link) => isPaymentLinkLive(link) !== link.stripeActive)
          .map(({ id }) => id),
      );
    } catch (error) {
      this.logger.warn(
        { productId, ...providerErrorLog(error) },
        'Payment Links of a changed product were not refreshed',
      );
    }
  }
}
