import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport } from 'nodemailer';

import type { EnvironmentVariables } from '../config/env.validation';
import { MailService, SMTP_TIMEOUTS } from './mail.service';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

const sendMail = jest.fn();
const close = jest.fn();
const createTransportMock = createTransport as jest.MockedFunction<
  typeof createTransport
>;

const BASE_ENVIRONMENT: Partial<EnvironmentVariables> = {
  SMTP_HOST: 'localhost',
  SMTP_PORT: 1025,
  SMTP_SECURE: false,
  MAIL_FROM: 'T-Shirt Store <no-reply@tshirt-store.test>',
};

const serviceWith = (overrides: Partial<EnvironmentVariables> = {}) => {
  const values = { ...BASE_ENVIRONMENT, ...overrides };

  return new MailService({
    get: (key: keyof EnvironmentVariables) => values[key],
  } as unknown as ConfigService<EnvironmentVariables, true>);
};

describe('MailService', () => {
  beforeEach(() => {
    sendMail.mockReset().mockResolvedValue(undefined);
    close.mockReset();
    createTransportMock.mockReset().mockReturnValue({
      sendMail,
      close,
    } as unknown as ReturnType<typeof createTransport>);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('transport', () => {
    it('is built from the configured host, port and TLS flag', () => {
      serviceWith();

      expect(createTransportMock).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'localhost',
          port: 1025,
          secure: false,
        }),
      );
    });

    it('bounds the connection, greeting and idle socket waits', () => {
      serviceWith();

      expect(createTransportMock).toHaveBeenCalledWith(
        expect.objectContaining(SMTP_TIMEOUTS),
      );
      expect(
        SMTP_TIMEOUTS.connectionTimeout +
          SMTP_TIMEOUTS.greetingTimeout +
          SMTP_TIMEOUTS.socketTimeout,
      ).toBeLessThan(30_000);
    });

    it('sends no credentials when none are configured', () => {
      serviceWith();

      expect(createTransportMock.mock.calls[0][0]).not.toHaveProperty('auth');
    });

    it('sends credentials when both are configured', () => {
      serviceWith({ SMTP_USER: 'apikey', SMTP_PASSWORD: 'secret' });

      expect(createTransportMock).toHaveBeenCalledWith(
        expect.objectContaining({ auth: { user: 'apikey', pass: 'secret' } }),
      );
    });

    it('refuses to send credentials over a connection STARTTLS did not encrypt', () => {
      serviceWith({ SMTP_USER: 'apikey', SMTP_PASSWORD: 'secret' });

      expect(createTransportMock).toHaveBeenCalledWith(
        expect.objectContaining({ requireTLS: true }),
      );
    });

    it('still reaches a local server without TLS when no credentials are set', () => {
      serviceWith();

      expect(createTransportMock.mock.calls[0][0]).not.toHaveProperty(
        'requireTLS',
      );
    });

    it('sends no credentials when only one half is configured', () => {
      serviceWith({ SMTP_USER: 'apikey' });

      expect(createTransportMock.mock.calls[0][0]).not.toHaveProperty('auth');
    });
  });

  describe('send', () => {
    it('stamps every message with the configured sender', async () => {
      await serviceWith().send({
        to: 'ana@example.com',
        subject: 'Your password was changed',
        text: 'If this was not you, contact us.',
      });

      expect(sendMail).toHaveBeenCalledWith({
        from: 'T-Shirt Store <no-reply@tshirt-store.test>',
        to: 'ana@example.com',
        subject: 'Your password was changed',
        text: 'If this was not you, contact us.',
      });
    });

    it('passes an HTML body through when one is supplied', async () => {
      await serviceWith().send({
        to: 'ana@example.com',
        subject: 'Back in stock',
        text: 'fallback',
        html: '<p>fallback</p>',
      });

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ html: '<p>fallback</p>' }),
      );
    });

    it('logs a masked recipient, not the address itself', async () => {
      const logged = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);

      await serviceWith().send({
        to: 'ana.rivera@example.com',
        subject: 'Your password was changed',
        text: 'body',
      });

      const [payload] = logged.mock.calls[0] as [{ to: string }];
      expect(payload.to).toBe('a***@example.com');
      expect(JSON.stringify(payload)).not.toContain('ana.rivera');
    });

    it.each([
      ['no local part', '@example.com'],
      ['no @ at all', 'ana.rivera.example.com'],
    ])('logs only *** for a recipient with %s', async (_case, to) => {
      const logged = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);

      await serviceWith().send({ to, subject: 's', text: 't' });

      const [payload] = logged.mock.calls[0] as [{ to: string }];
      expect(payload.to).toBe('***');
    });

    it('masks up to the last @, so a quoted local part does not leak', async () => {
      const logged = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);

      await serviceWith().send({
        to: '"ana@home"@example.com',
        subject: 's',
        text: 't',
      });

      const [payload] = logged.mock.calls[0] as [{ to: string }];
      expect(payload.to).toBe('"***@example.com');
    });

    it('still delivers to the real address', async () => {
      await serviceWith().send({
        to: 'ana.rivera@example.com',
        subject: 's',
        text: 't',
      });

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'ana.rivera@example.com' }),
      );
    });

    it('surfaces a transport failure to the caller', async () => {
      sendMail.mockRejectedValue(new Error('connection refused'));

      await expect(
        serviceWith().send({ to: 'ana@example.com', subject: 's', text: 't' }),
      ).rejects.toThrow('connection refused');
    });

    it('does not log a message as sent when the transport fails', async () => {
      const logged = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      sendMail.mockRejectedValue(new Error('connection refused'));

      await expect(
        serviceWith().send({ to: 'ana@example.com', subject: 's', text: 't' }),
      ).rejects.toThrow();
      expect(logged).not.toHaveBeenCalled();
    });
  });

  it('closes the transport on shutdown', async () => {
    await serviceWith().onApplicationShutdown();

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('waits for the emails in progress before closing the transport', async () => {
    let deliver: () => void = () => undefined;
    sendMail.mockReturnValue(
      new Promise<void>((resolve) => {
        deliver = resolve;
      }),
    );
    const service = serviceWith();
    const sending = service.send({
      to: 'ana@example.com',
      subject: 'Reset your password',
      text: 't',
    });

    const closing = service.onApplicationShutdown();
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();

    deliver();
    await sending;
    await closing;
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('still closes the transport when a send in progress fails', async () => {
    sendMail.mockRejectedValue(new Error('connection refused'));
    const service = serviceWith();
    const failed = expect(
      service.send({ to: 'ana@example.com', subject: 's', text: 't' }),
    ).rejects.toThrow('connection refused');

    await service.onApplicationShutdown();

    await failed;
    expect(close).toHaveBeenCalledTimes(1);
  });
});
