import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';

import type { MailService } from '../../mail/mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  type PasswordChangedJob,
  SEND_PASSWORD_CHANGED_JOB,
} from '../stock-notification.queue';
import { PasswordChangedWorker } from './password-changed.worker';

const USER_ID = '11111111-1111-4111-8111-111111111111';

const job = (name = SEND_PASSWORD_CHANGED_JOB) =>
  ({
    id: '7',
    name,
    attemptsMade: 1,
    data: { userId: USER_ID },
  }) as Job<PasswordChangedJob>;

describe('PasswordChangedWorker', () => {
  const findUnique = jest.fn();
  const send = jest.fn();
  const prisma = { user: { findUnique } } as unknown as PrismaService;
  const mail = { send } as unknown as MailService;
  const worker = new PasswordChangedWorker(prisma, mail);

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue({ email: 'ana@example.com' });
    send.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends the email to the address stored now', async () => {
    await worker.process(job());

    expect(findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { email: true },
    });
    expect(send).toHaveBeenCalledWith({
      to: 'ana@example.com',
      subject: 'Your password was changed',
      text: 'Your T-Shirt Store password was changed.',
    });
  });

  it('throws an SMTP failure, so BullMQ retries the job', async () => {
    send.mockRejectedValueOnce(new Error('smtp is down'));

    await expect(worker.process(job())).rejects.toThrow('smtp is down');
    await expect(worker.process(job())).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('sends nothing for a user that no longer exists', async () => {
    findUnique.mockResolvedValue(null);

    await worker.process(job());

    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a job it does not handle', async () => {
    await expect(worker.process(job('other'))).rejects.toThrow(
      'Unsupported password email job: other',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('logs a failed attempt without the recipient', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    worker.onFailed(
      job(),
      Object.assign(new Error('550 <ana@example.com> rejected'), {
        responseCode: 550,
      }),
    );

    expect(warn).toHaveBeenCalledWith(
      {
        jobId: '7',
        job: SEND_PASSWORD_CHANGED_JOB,
        attemptsMade: 1,
        error: 'Error',
        responseCode: 550,
      },
      'password email job failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ana@example.com');
  });

  it('logs a worker error through the redacting logger', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    worker.onError(new Error('connection lost'));

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error' }),
      'password email worker error',
    );
  });
});
