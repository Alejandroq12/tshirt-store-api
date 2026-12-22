import type { Job } from 'bullmq';

import type { StripeClient } from '../../payments/services/stripe.client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  type PaymentLinkSyncJob,
  SYNC_PAYMENT_LINK_JOB,
} from '../stock-notification.queue';
import { PaymentLinkSyncWorker } from './payment-link-sync.worker';

const LINK_ID = '11111111-1111-4111-8111-111111111111';

const job = (name = SYNC_PAYMENT_LINK_JOB) =>
  ({ name, data: { paymentLinkId: LINK_ID } }) as Job<PaymentLinkSyncJob>;

const storedLink = ({
  stripeActive = true,
  quantity = 2,
  stockQuantity = 5,
  isActive = true,
  deletedAt = null as Date | null,
} = {}) => ({
  id: LINK_ID,
  stripePaymentLinkId: 'plink_1',
  stripeActive,
  quantity,
  sku: { stockQuantity, product: { isActive, deletedAt } },
});

describe('PaymentLinkSyncWorker', () => {
  const findUnique = jest.fn();
  const updateMany = jest.fn();
  const setPaymentLinkActive = jest.fn();
  const prisma = {
    paymentLink: { findUnique, updateMany },
  } as unknown as PrismaService;
  const stripe = { setPaymentLinkActive } as unknown as StripeClient;
  const worker = new PaymentLinkSyncWorker(prisma, stripe);

  beforeEach(() => {
    jest.clearAllMocks();
    updateMany.mockResolvedValue({ count: 1 });
    setPaymentLinkActive.mockResolvedValue({ id: 'plink_1' });
  });

  it.each([
    ['an inactive product', { isActive: false }],
    ['a retired product', { deletedAt: new Date() }],
    ['stock below the quantity', { stockQuantity: 1 }],
  ])(
    'turns the link off at Stripe and then stores it for %s',
    async (_case, state) => {
      findUnique.mockResolvedValue(storedLink(state));

      await worker.process(job());

      expect(setPaymentLinkActive).toHaveBeenCalledTimes(1);
      expect(setPaymentLinkActive).toHaveBeenCalledWith('plink_1', false);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: LINK_ID, stripeActive: true },
        data: { stripeActive: false },
      });
      expect(setPaymentLinkActive.mock.invocationCallOrder[0]).toBeLessThan(
        updateMany.mock.invocationCallOrder[0],
      );
    },
  );

  it('turns a link on again once it is purchasable', async () => {
    findUnique.mockResolvedValue(storedLink({ stripeActive: false }));

    await worker.process(job());

    expect(setPaymentLinkActive).toHaveBeenCalledWith('plink_1', true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: LINK_ID, stripeActive: false },
      data: { stripeActive: true },
    });
  });

  it('calls nothing when the stored state already matches the rule', async () => {
    findUnique.mockResolvedValue(storedLink());

    await worker.process(job());

    expect(setPaymentLinkActive).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('ignores a link that no longer exists', async () => {
    findUnique.mockResolvedValue(null);

    await worker.process(job());

    expect(setPaymentLinkActive).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects an unknown job name', async () => {
    await expect(worker.process(job('other'))).rejects.toThrow(
      'Unsupported Payment Link sync job: other',
    );
  });
});
