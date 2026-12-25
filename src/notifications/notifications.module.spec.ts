import {
  SEND_STOCK_NOTIFICATION_JOB,
  STOCK_NOTIFICATION_QUEUE,
} from './delivery/stock-notification.queue';
import {
  PAYMENT_LINK_SYNC_QUEUE,
  SYNC_PAYMENT_LINK_JOB,
} from './payment-link-sync/payment-link-sync.queue';
import {
  PAYMENT_REFUND_QUEUE,
  REFUND_PAYMENT_JOB,
} from './payment-refund/payment-refund.queue';
import {
  REFUND_EMAIL_QUEUE,
  SEND_REFUND_EMAIL_JOB,
} from './refund-email/refund-email.queue';
import {
  PASSWORD_CHANGED_QUEUE,
  SEND_PASSWORD_CHANGED_JOB,
} from './password-changed/password-changed.queue';
import {
  PROCESS_STRIPE_EVENT_JOB,
  RECONCILIATION_QUEUE,
  RECONCILIATION_SCHEDULER_ID,
  SCAN_PENDING_JOB,
} from './reconciliation/reconciliation.queue';

// Redis keeps jobs under these names across a deploy. A renamed queue leaves
// its waiting jobs with no worker, a renamed job is rejected by its worker, and
// a renamed scheduler id leaves the old schedule running beside the new one.
// The expected values are written out so that a rename fails here.
describe('names kept in Redis', () => {
  it('keeps the name of every queue', () => {
    expect({
      STOCK_NOTIFICATION_QUEUE,
      RECONCILIATION_QUEUE,
      PAYMENT_LINK_SYNC_QUEUE,
      PAYMENT_REFUND_QUEUE,
      REFUND_EMAIL_QUEUE,
      PASSWORD_CHANGED_QUEUE,
    }).toEqual({
      STOCK_NOTIFICATION_QUEUE: 'stock-notifications',
      RECONCILIATION_QUEUE: 'reconciliation',
      PAYMENT_LINK_SYNC_QUEUE: 'payment-link-sync',
      PAYMENT_REFUND_QUEUE: 'payment-refunds',
      REFUND_EMAIL_QUEUE: 'refund-emails',
      PASSWORD_CHANGED_QUEUE: 'password-changed-emails',
    });
  });

  it('keeps the name of every job', () => {
    expect({
      SEND_STOCK_NOTIFICATION_JOB,
      SCAN_PENDING_JOB,
      PROCESS_STRIPE_EVENT_JOB,
      SYNC_PAYMENT_LINK_JOB,
      REFUND_PAYMENT_JOB,
      SEND_REFUND_EMAIL_JOB,
      SEND_PASSWORD_CHANGED_JOB,
    }).toEqual({
      SEND_STOCK_NOTIFICATION_JOB: 'send-stock-notification',
      SCAN_PENDING_JOB: 'scan-pending',
      PROCESS_STRIPE_EVENT_JOB: 'process-stripe-event',
      SYNC_PAYMENT_LINK_JOB: 'sync-payment-link',
      REFUND_PAYMENT_JOB: 'refund-payment',
      SEND_REFUND_EMAIL_JOB: 'send-refund-email',
      SEND_PASSWORD_CHANGED_JOB: 'send-password-changed',
    });
  });

  it('keeps the id of the scheduled scan', () => {
    expect(RECONCILIATION_SCHEDULER_ID).toBe('pending-reconciliation');
  });
});
