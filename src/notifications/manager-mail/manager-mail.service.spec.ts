import { UserRole } from '@prisma/client';

import type { MailService } from '../../mail/mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { ManagerMailService } from './manager-mail.service';

const MESSAGE = { subject: 'Subject', text: 'Text' };

const smtpRefusal = (command: string) =>
  Object.assign(new Error('550 rejected'), {
    code: 'EENVELOPE',
    command,
    responseCode: 550,
  });

describe('ManagerMailService', () => {
  const findMany = jest.fn();
  const send = jest.fn();
  const service = new ManagerMailService(
    { user: { findMany } } as unknown as PrismaService,
    { send } as unknown as MailService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    findMany.mockResolvedValue([
      { email: 'leo@example.com' },
      { email: 'mia@example.com' },
    ]);
    send.mockResolvedValue(undefined);
  });

  it('writes one email to every manager', async () => {
    await expect(service.send(MESSAGE)).resolves.toBeNull();

    expect(findMany).toHaveBeenCalledWith({
      where: { role: UserRole.MANAGER },
      select: { email: true },
      orderBy: { email: 'asc' },
    });
    expect(send.mock.calls).toEqual([
      [{ to: 'leo@example.com, mia@example.com', ...MESSAGE }],
    ]);
  });

  it('answers why nobody was told when there are no managers', async () => {
    findMany.mockResolvedValue([]);

    await expect(service.send(MESSAGE)).resolves.toBe('there are no managers');

    expect(send).not.toHaveBeenCalled();
  });

  it('answers why nobody was told when the server refuses every manager', async () => {
    send.mockRejectedValue(smtpRefusal('RCPT TO'));

    await expect(service.send(MESSAGE)).resolves.toBe(
      'every manager was refused',
    );
  });

  it.each([
    ['the sender is refused', smtpRefusal('MAIL FROM')],
    ['SMTP is down', new Error('smtp is down')],
  ])('fails for a retry when %s', async (_case, error) => {
    send.mockRejectedValue(error);

    await expect(service.send(MESSAGE)).rejects.toBe(error);
  });
});
