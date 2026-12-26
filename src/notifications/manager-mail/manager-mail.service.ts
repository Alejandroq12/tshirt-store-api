import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';

import { type EmailMessage, MailService } from '../../mail/mail.service';
import { isRecipientRefused } from '../../mail/recipient-refusal';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class ManagerMailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  /**
   * One email to every manager, so a retry cannot reach some of them twice. The
   * server delivers it to the addresses it accepts.
   *
   * Answers null when it went out, or why nobody can be told: a retry would
   * change nothing then, and the caller logs what was lost. Any other failure
   * is thrown for a retry.
   */
  async send(message: Omit<EmailMessage, 'to'>): Promise<string | null> {
    const managers = await this.prisma.user.findMany({
      where: { role: UserRole.MANAGER },
      select: { email: true },
      orderBy: { email: 'asc' },
    });
    if (managers.length === 0) return 'there are no managers';

    try {
      await this.mail.send({
        to: managers.map(({ email }) => email).join(', '),
        ...message,
      });
      return null;
    } catch (error) {
      if (!isRecipientRefused(error)) throw error;
      return 'every manager was refused';
    }
  }
}
