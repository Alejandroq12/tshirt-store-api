import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type PaymentLink, Prisma } from '@prisma/client';
import type Stripe from 'stripe';

import type { SessionPrincipal } from '../../../auth/types/session-principal';
import { toMinorUnits } from '../../../common/money/minor-units';
import { pageSize } from '../../../common/pagination/page-size';
import type { EnvironmentVariables } from '../../../config/env.validation';
import { providerErrorLog } from '../../../logging/provider-error';
import { PaymentLinkSyncProducer } from '../../../notifications/payment-link-sync/payment-link-sync.producer';
import { PrismaService } from '../../../prisma/prisma.service';
import { isOnSale } from '../../../products/on-sale';
import {
  ListPaymentLinksQuery,
  PaymentLinkCreateRequest,
  PaymentLinkUpdateRequest,
} from '../../payments.dto';
import { amountNotChargeable } from '../amount-not-chargeable';
import { isAmountRefused, StripeClient } from '../stripe.client';
import { paymentLinkResponse } from './payment-link-response';
import type {
  PaymentLinkPageResponse,
  PaymentLinkResponse,
} from '../../types/payments.types';

const SKU_FOR_LINK_SELECT = {
  id: true,
  skuCode: true,
  size: true,
  color: true,
  price: true,
  product: {
    select: { id: true, name: true, isActive: true, deletedAt: true },
  },
} satisfies Prisma.ProductSkuSelect;

type SkuForLink = Prisma.ProductSkuGetPayload<{
  select: typeof SKU_FOR_LINK_SELECT;
}>;

@Injectable()
export class PaymentLinksService {
  private readonly logger = new Logger(PaymentLinksService.name);
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
    private readonly sync: PaymentLinkSyncProducer,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async create(
    input: PaymentLinkCreateRequest,
    user: SessionPrincipal,
  ): Promise<PaymentLinkResponse> {
    const sku = await this.prisma.productSku.findUnique({
      where: { id: input.skuId },
      select: SKU_FOR_LINK_SELECT,
    });

    if (!sku) throw new NotFoundException();
    if (!isOnSale(sku.product)) throw new ConflictException();

    const stripeLink = await this.createStripeLink(sku, input.quantity);
    const link = await this.saveLink(stripeLink, {
      skuId: sku.id,
      quantity: input.quantity,
      unitPrice: sku.price,
      createdBy: user.id,
    });

    return paymentLinkResponse(link, this.currency);
  }

  async list({
    limit: requested,
    offset,
  }: ListPaymentLinksQuery): Promise<PaymentLinkPageResponse> {
    const limit = pageSize(requested);
    const [links, total] = await this.prisma.$transaction([
      this.prisma.paymentLink.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
      }),
      this.prisma.paymentLink.count(),
    ]);

    return {
      items: links.map((link) => paymentLinkResponse(link, this.currency)),
      pagination: { limit, offset, total },
    };
  }

  async update(
    id: string,
    { disabled }: PaymentLinkUpdateRequest,
  ): Promise<PaymentLinkResponse> {
    // Matches only a link in the other state, so switching off a link that is
    // off keeps the time of the first one.
    await this.prisma.paymentLink.updateMany({
      where: { id, disabledAt: disabled ? null : { not: null } },
      data: { disabledAt: disabled ? new Date() : null },
    });
    const link = await this.prisma.paymentLink.findUnique({ where: { id } });
    if (!link) throw new NotFoundException();

    // The job compares the link with the whole rule. If it does not reach Redis,
    // the reconciliation scan finds the same link.
    await this.sync.enqueue([link.id]);
    return paymentLinkResponse(link, this.currency);
  }

  private async createStripeLink(
    sku: SkuForLink,
    quantity: number,
  ): Promise<Stripe.PaymentLink> {
    try {
      return await this.stripe.createPaymentLink({
        line_items: [
          {
            price_data: {
              currency: this.currency.toLowerCase(),
              product_data: { name: sku.product.name },
              unit_amount: toMinorUnits(sku.price),
            },
            quantity,
          },
        ],
        metadata: {
          skuId: sku.id,
          quantity: String(quantity),
        },
        // A delayed method such as ACH or SEPA completes the session unpaid
        // and confirms later through an event the webhook does not handle,
        // so the money would be taken and no order created.
        payment_method_types: ['card'],
      });
    } catch (error) {
      if (isAmountRefused(error)) throw amountNotChargeable();
      this.logger.warn(
        { skuId: sku.id, ...providerErrorLog(error) },
        'Stripe did not create the Payment Link',
      );
      throw new BadGatewayException();
    }
  }

  private async saveLink(
    stripeLink: Stripe.PaymentLink,
    link: Pick<PaymentLink, 'skuId' | 'quantity' | 'unitPrice' | 'createdBy'>,
  ): Promise<PaymentLink> {
    try {
      return await this.prisma.paymentLink.create({
        data: {
          ...link,
          stripePaymentLinkId: stripeLink.id,
          url: stripeLink.url,
        },
      });
    } catch (error) {
      await this.deactivateUnsavedLink(stripeLink.id);
      throw error;
    }
  }

  // A live link with no local row can still be paid, and the webhook cannot
  // match that Checkout Session to a SKU, so the link is switched off. The
  // insert error is what the caller sees; a failure here is only logged.
  private async deactivateUnsavedLink(
    stripePaymentLinkId: string,
  ): Promise<void> {
    try {
      await this.stripe.setPaymentLinkActive(stripePaymentLinkId, false);
    } catch (error) {
      this.logger.error(
        { stripePaymentLinkId, ...providerErrorLog(error) },
        'Payment Link has no local row and was not deactivated at Stripe',
      );
    }
  }
}
