import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';

import { PasswordService } from '../src/auth/services/password.service';
import { MailService } from '../src/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';
import { truncateAll } from './support/database';

describe('a reset email requested right before shutdown (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    // The real MailService, so its shutdown hook is the one under test.
    app = (await createTestApp()) as INestApplication<App>;
    prisma = app.get(PrismaService);
    await truncateAll(prisma);
  });

  it('is delivered before the app finishes closing', async () => {
    const delivered: string[] = [];
    // A slow SMTP server: the API answers 202 long before it accepts the email.
    const transporter = (
      app.get(MailService) as unknown as {
        transporter: { sendMail: (message: { to: string }) => Promise<void> };
      }
    ).transporter;
    jest
      .spyOn(transporter, 'sendMail')
      .mockImplementation(async (message: { to: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        delivered.push(message.to);
      });

    await prisma.user.create({
      data: {
        email: 'ana@example.com',
        passwordHash: await app.get(PasswordService).hash('example-password'),
        firstName: 'Ana',
        lastName: 'Rivera',
      },
    });

    await request(app.getHttpServer())
      .post('/v1/auth/forgot-password')
      .send({ email: 'ana@example.com' })
      .expect(202);
    expect(delivered).toEqual([]);

    await truncateAll(prisma);
    await app.close();

    expect(delivered).toEqual(['ana@example.com']);
  });
});
