// Its own queue, so a failed alert never repeats the payment or the refund that
// went to review.
export const REVIEW_ALERT_QUEUE = 'review-alerts';
export const SEND_REVIEW_ALERT_JOB = 'send-review-alert';

// Only the stored event's id: the worker reads the managers' addresses when it
// sends, so Redis never holds them.
export interface ReviewAlertJob {
  eventId: string;
}
