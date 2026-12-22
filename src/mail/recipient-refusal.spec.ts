import { isRecipientRefused } from './recipient-refusal';

const smtpError = (command: string, responseCode: number) =>
  Object.assign(new Error('Message failed'), {
    code: 'EENVELOPE',
    command,
    responseCode,
  });

describe('isRecipientRefused', () => {
  it('recognises a permanent refusal of the recipient', () => {
    expect(isRecipientRefused(smtpError('RCPT TO', 550))).toBe(true);
    expect(isRecipientRefused(smtpError('RCPT TO', 553))).toBe(true);
  });

  it('keeps a refused sender retryable even with the same code and 550', () => {
    expect(isRecipientRefused(smtpError('MAIL FROM', 550))).toBe(false);
  });

  it('keeps a temporary refusal of the recipient retryable', () => {
    expect(isRecipientRefused(smtpError('RCPT TO', 450))).toBe(false);
  });

  it('keeps errors without an SMTP command retryable', () => {
    expect(
      isRecipientRefused(
        Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      ),
    ).toBe(false);
    expect(isRecipientRefused({ command: 'RCPT TO', responseCode: 550 })).toBe(
      false,
    );
  });
});
