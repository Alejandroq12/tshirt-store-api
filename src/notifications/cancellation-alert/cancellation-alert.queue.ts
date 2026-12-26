// Its own queue, so a failed alert never repeats the refund of the same order.
export const CANCELLATION_ALERT_QUEUE = 'cancellation-alerts';
export const SEND_CANCELLATION_ALERT_JOB = 'send-cancellation-alert';

// Only the order's id: the worker reads the managers' addresses when it sends,
// so Redis never holds them.
export interface CancellationAlertJob {
  orderId: string;
}
