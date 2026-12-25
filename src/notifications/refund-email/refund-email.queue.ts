// Its own queue, so a failed email never runs the refund again.
export const REFUND_EMAIL_QUEUE = 'refund-emails';
export const SEND_REFUND_EMAIL_JOB = 'send-refund-email';

// Only the stored event's id: the worker reads the buyer's address when it
// sends, so Redis never holds it.
export interface RefundEmailJob {
  eventId: string;
}
