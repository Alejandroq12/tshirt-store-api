import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';

import type { EnvironmentVariables } from '../config/env.validation';

const maskAddress = (address: string): string => {
  const at = address.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${address.slice(0, 1)}***${address.slice(at)}`;
};

// Password emails are sent after the response or from a queue worker, and a
// shutdown waits for each send in progress, so every SMTP wait is bounded
// well under Heroku's 30 s SIGTERM grace and BullMQ's 30 s job lock;
// nodemailer's defaults run to minutes.
export const SMTP_TIMEOUTS = {
  connectionTimeout: 5_000,
  greetingTimeout: 5_000,
  socketTimeout: 10_000,
} as const;

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

@Injectable()
export class MailService implements OnApplicationShutdown {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: Transporter;
  private readonly from: string;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    const user = config.get('SMTP_USER', { infer: true });
    const pass = config.get('SMTP_PASSWORD', { infer: true });

    this.from = config.get('MAIL_FROM', { infer: true });
    this.transporter = createTransport({
      host: config.get('SMTP_HOST', { infer: true }),
      port: config.get('SMTP_PORT', { infer: true }),
      secure: config.get('SMTP_SECURE', { infer: true }),
      ...SMTP_TIMEOUTS,
      // On a plain connection nodemailer upgrades only when the server
      // advertises STARTTLS, so a path that strips it receives the password
      // in clear text. With credentials, no upgrade means no AUTH. A local
      // catcher such as Mailpit takes no credentials and stays reachable.
      ...(user && pass ? { auth: { user, pass }, requireTLS: true } : {}),
    });
  }

  async send(message: EmailMessage): Promise<void> {
    const sending = this.transporter.sendMail({ from: this.from, ...message });
    this.inFlight.add(sending);
    try {
      await sending;
    } finally {
      this.inFlight.delete(sending);
    }

    this.logger.log(
      { to: maskAddress(message.to), subject: message.subject },
      'email sent',
    );
  }

  // The reset email is sent after the response and lives only in memory, so a
  // restart that closed the transport first lost it. This hook runs after
  // every destroy hook; a send a worker starts meanwhile is waited for too.
  async onApplicationShutdown(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
    this.transporter.close();
  }
}
