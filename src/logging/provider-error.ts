// A provider's error text can carry what it was sent: a Stripe error can hold
// the whole Payment Intent with its client secret, and an SMTP rejection
// quotes the recipient. pino's path redaction does not reach free text, so a
// provider failure is logged by its class and the provider's own codes.
export interface ProviderErrorLog {
  error: string;
  type?: string;
  code?: string;
  statusCode?: number;
  responseCode?: number;
  requestId?: string;
}

interface ProviderErrorShape {
  type?: unknown;
  code?: unknown;
  statusCode?: unknown;
  responseCode?: unknown;
  requestId?: unknown;
  $metadata?: { httpStatusCode?: unknown; requestId?: unknown };
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

export const providerErrorLog = (error: unknown): ProviderErrorLog => {
  if (!(error instanceof Error)) return { error: typeof error };

  // Stripe sets type, code, statusCode and requestId; nodemailer sets code
  // and responseCode; the AWS SDK reports status and request id in $metadata.
  const shape = error as Error & ProviderErrorShape;
  const fields: Omit<ProviderErrorLog, 'error'> = {
    type: text(shape.type),
    code: text(shape.code),
    statusCode:
      count(shape.statusCode) ?? count(shape.$metadata?.httpStatusCode),
    responseCode: count(shape.responseCode),
    requestId: text(shape.requestId) ?? text(shape.$metadata?.requestId),
  };

  return {
    error: error.name,
    ...Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ),
  };
};
