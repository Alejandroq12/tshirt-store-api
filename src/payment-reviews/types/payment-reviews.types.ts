export interface PaymentReviewResponse {
  id: string;
  status: 'open' | 'settled';
  reason: string | null;
  stripeEventId: string;
  stripePaymentIntentId: string | null;
  orderId: string | null;
  buyerEmail: string | null;
  amount: string | null;
  openedAt: string;
  settledAt: string | null;
  note: string | null;
}

export interface PaymentReviewPageResponse {
  items: PaymentReviewResponse[];
  pagination: { limit: number; offset: number; total: number };
}
