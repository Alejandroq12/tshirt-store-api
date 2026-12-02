import { providerErrorLog } from './provider-error';

describe('providerErrorLog', () => {
  it('keeps a Stripe error’s type, code, status and request id, not its message', () => {
    const stripeError = Object.assign(
      new Error('No such payment_intent; client_secret pi_1_secret_abc'),
      {
        name: 'StripeInvalidRequestError',
        type: 'StripeInvalidRequestError',
        code: 'resource_missing',
        statusCode: 404,
        requestId: 'req_123',
        raw: { payment_intent: { client_secret: 'pi_1_secret_abc' } },
      },
    );

    const logged = providerErrorLog(stripeError);

    expect(logged).toEqual({
      error: 'StripeInvalidRequestError',
      type: 'StripeInvalidRequestError',
      code: 'resource_missing',
      statusCode: 404,
      requestId: 'req_123',
    });
    expect(JSON.stringify(logged)).not.toContain('secret');
  });

  it('keeps an SMTP code and response code, not the quoted recipient', () => {
    const smtpError = Object.assign(
      new Error('550 5.1.1 <ana@example.com>: Recipient address rejected'),
      { code: 'EENVELOPE', responseCode: 550 },
    );

    expect(providerErrorLog(smtpError)).toEqual({
      error: 'Error',
      code: 'EENVELOPE',
      responseCode: 550,
    });
  });

  it('reads the AWS SDK status and request id from $metadata', () => {
    const s3Error = Object.assign(new Error('Access Denied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403, requestId: 'AWS123' },
    });

    expect(providerErrorLog(s3Error)).toEqual({
      error: 'AccessDenied',
      statusCode: 403,
      requestId: 'AWS123',
    });
  });

  it('names the type of a rejection that is not an Error', () => {
    expect(providerErrorLog('provider unavailable')).toEqual({
      error: 'string',
    });
  });
});
