import { EventEmitter } from 'node:events';

import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';

import {
  SEND_STOCK_NOTIFICATION_JOB,
  STOCK_NOTIFICATION_QUEUE,
} from './delivery/stock-notification.queue';
import {
  PAYMENT_LINK_SYNC_QUEUE,
  SYNC_PAYMENT_LINK_JOB,
} from './payment-link-sync/payment-link-sync.queue';
import {
  CHECK_REFUND_JOB,
  PAYMENT_REFUND_QUEUE,
  REFUND_PAYMENT_JOB,
} from './payment-refund/payment-refund.queue';
import {
  REFUND_EMAIL_QUEUE,
  SEND_REFUND_EMAIL_JOB,
} from './refund-email/refund-email.queue';
import {
  CANCELLATION_ALERT_QUEUE,
  SEND_CANCELLATION_ALERT_JOB,
} from './cancellation-alert/cancellation-alert.queue';
import {
  REVIEW_ALERT_QUEUE,
  SEND_REVIEW_ALERT_JOB,
} from './review-alert/review-alert.queue';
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
import { NotificationsModule, QUEUE_NAMES } from './notifications.module';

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
      REVIEW_ALERT_QUEUE,
      CANCELLATION_ALERT_QUEUE,
      PASSWORD_CHANGED_QUEUE,
    }).toEqual({
      STOCK_NOTIFICATION_QUEUE: 'stock-notifications',
      RECONCILIATION_QUEUE: 'reconciliation',
      PAYMENT_LINK_SYNC_QUEUE: 'payment-link-sync',
      PAYMENT_REFUND_QUEUE: 'payment-refunds',
      REFUND_EMAIL_QUEUE: 'refund-emails',
      REVIEW_ALERT_QUEUE: 'review-alerts',
      CANCELLATION_ALERT_QUEUE: 'cancellation-alerts',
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
      CHECK_REFUND_JOB,
      SEND_REFUND_EMAIL_JOB,
      SEND_REVIEW_ALERT_JOB,
      SEND_CANCELLATION_ALERT_JOB,
      SEND_PASSWORD_CHANGED_JOB,
    }).toEqual({
      SEND_STOCK_NOTIFICATION_JOB: 'send-stock-notification',
      SCAN_PENDING_JOB: 'scan-pending',
      PROCESS_STRIPE_EVENT_JOB: 'process-stripe-event',
      SYNC_PAYMENT_LINK_JOB: 'sync-payment-link',
      REFUND_PAYMENT_JOB: 'refund-payment',
      CHECK_REFUND_JOB: 'check-refund',
      SEND_REFUND_EMAIL_JOB: 'send-refund-email',
      SEND_REVIEW_ALERT_JOB: 'send-review-alert',
      SEND_CANCELLATION_ALERT_JOB: 'send-cancellation-alert',
      SEND_PASSWORD_CHANGED_JOB: 'send-password-changed',
    });
  });

  it('keeps the id of the scheduled scan', () => {
    expect(RECONCILIATION_SCHEDULER_ID).toBe('pending-reconciliation');
  });
});

describe('the connection errors of the queues', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(QUEUE_NAMES)('logs the ones of %s with its name', (name) => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const queues = new Map(
      QUEUE_NAMES.map((queue) => [getQueueToken(queue), new EventEmitter()]),
    );
    const modules = {
      get: (token: string) => queues.get(token),
    } as unknown as ModuleRef;
    new NotificationsModule(modules).onModuleInit();

    queues.get(getQueueToken(name))!.emit(
      'error',
      Object.assign(new Error('connect redis://:secret@host'), {
        code: 'ECONNREFUSED',
      }),
    );

    expect(error.mock.calls).toEqual([
      [
        { queue: name, error: 'Error', code: 'ECONNREFUSED' },
        'queue connection error',
      ],
    ]);
  });
});
