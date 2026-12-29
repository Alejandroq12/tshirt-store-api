export interface PaymentLinkResponse {
  id: string;
  skuId: string;
  quantity: number;
  unitPrice: string | null;
  currency: string;
  url: string;
  active: boolean;
  disabledAt: string | null;
  createdAt: string;
}

export interface PaymentLinkPageResponse {
  items: PaymentLinkResponse[];
  pagination: { limit: number; offset: number; total: number };
}

export interface PaymentIntentResponse {
  id: string;
  orderId: string;
  clientSecret: string;
  amount: string;
  currency: string;
}
