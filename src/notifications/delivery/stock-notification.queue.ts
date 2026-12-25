export const STOCK_NOTIFICATION_QUEUE = 'stock-notifications';
export const SEND_STOCK_NOTIFICATION_JOB = 'send-stock-notification';

export interface StockNotificationJob {
  notificationId: string;
}
