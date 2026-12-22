import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type User, UserRole } from '@prisma/client';

import { ValidationProblemException } from '../../common/problems';
import { durationMilliseconds } from '../../config/duration';
import type { EnvironmentVariables } from '../../config/env.validation';
import { type EmailMessage, MailService } from '../../mail/mail.service';
import { providerErrorLog } from '../../logging/provider-error';
import { PasswordChangedProducer } from '../../notifications/password-changed/password-changed.producer';
import { PASSWORD_CHANGED_EMAIL } from '../../notifications/password-changed/password-changed.worker';
import { PrismaService } from '../../prisma/prisma.service';
import type { SessionPrincipal } from '../types/session-principal';
import {
  ChangePasswordRequest,
  LoginRequest,
  ResetPasswordRequest,
  SignUpRequest,
} from '../auth.dto';
import { PasswordService } from './password.service';
import { SecretTokenService } from './secret-token.service';
import { TokenService } from './token.service';
import type {
  UserResponse,
  AuthSessionResponse,
  AccessTokenResponse,
} from '../types/auth.types';

type SessionUser = Pick<
  User,
  'id' | 'email' | 'firstName' | 'lastName' | 'role'
>;

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

// users.email is varchar(255). Lowercasing can lengthen an address: U+0130
// becomes two code points, so the DTO's check on the raw value is not enough.
const EMAIL_MAX_CODE_POINTS = 255;

const userResponse = (user: SessionUser): UserResponse => ({
  id: user.id,
  email: user.email,
  firstName: user.firstName,
  lastName: user.lastName,
  role: user.role === UserRole.MANAGER ? 'manager' : 'client',
});

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly resetTokenTtl: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly secretTokens: SecretTokenService,
    private readonly tokens: TokenService,
    private readonly mail: MailService,
    private readonly passwordChanged: PasswordChangedProducer,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.resetTokenTtl = durationMilliseconds(
      config.get('PASSWORD_RESET_TOKEN_TTL', { infer: true }),
    );
  }

  async signUp(input: SignUpRequest): Promise<AuthSessionResponse> {
    const email = normalizeEmail(input.email);
    if ([...email].length > EMAIL_MAX_CODE_POINTS) {
      throw new ValidationProblemException([
        {
          field: 'email',
          message: `email must be shorter than or equal to ${EMAIL_MAX_CODE_POINTS} characters`,
        },
      ]);
    }

    const passwordHash = await this.passwords.hash(input.password);
    const user: SessionUser = {
      id: randomUUID(),
      email,
      firstName: input.firstName,
      lastName: input.lastName,
      role: UserRole.CLIENT,
    };
    const issued = await this.issueSession(user);

    await this.prisma.$transaction(async (transaction) => {
      await transaction.user.create({
        data: { ...user, passwordHash },
      });
      await transaction.session.create({ data: issued.session });
    });

    return issued.response;
  }

  async login(input: LoginRequest): Promise<AuthSessionResponse> {
    const user = await this.prisma.user.findUnique({
      where: { email: normalizeEmail(input.email) },
    });

    if (!user) {
      await this.passwords.hash(input.password);
      throw new UnauthorizedException();
    }

    if (!(await this.passwords.verify(input.password, user.passwordHash))) {
      throw new UnauthorizedException();
    }

    const issued = await this.issueSession(user);
    await this.prisma.$transaction(async (transaction) => {
      // A reset or change that commits after the verify above revokes every
      // session but this one, which does not exist yet. FOR SHARE waits for
      // such an update to commit, or holds it until this insert commits so its
      // revocation sees the new session.
      const [current] = await transaction.$queryRaw<
        { password_hash: string }[]
      >(
        Prisma.sql`SELECT password_hash FROM users WHERE id = ${user.id}::uuid FOR SHARE`,
      );
      if (current?.password_hash !== user.passwordHash) {
        throw new UnauthorizedException();
      }

      await transaction.session.create({ data: issued.session });
    });

    return issued.response;
  }

  async logout(user: SessionPrincipal): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: user.sessionId, userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async refreshAccessToken(refreshToken: string): Promise<AccessTokenResponse> {
    const claims = await this.tokens.verifyRefreshToken(refreshToken);
    const session = await this.prisma.session.findFirst({
      where: {
        id: claims.sid,
        userId: claims.sub,
        refreshTokenHash: this.secretTokens.digest(refreshToken),
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: {
        user: {
          select: {
            id: true,
            role: true,
          },
        },
      },
    });

    if (!session) throw new UnauthorizedException();

    const access = await this.tokens.issueAccessToken({
      id: session.user.id,
      role: session.user.role,
      sessionId: claims.sid,
    });

    return {
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt.toISOString(),
    };
  }

  async forgotPassword(email: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { email: normalizeEmail(email) },
      select: { id: true, email: true },
    });

    if (!user) return;

    const token = this.secretTokens.generate();
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: this.secretTokens.digest(token),
        expiresAt: new Date(Date.now() + this.resetTokenTtl),
      },
    });

    this.notify(
      {
        to: user.email,
        subject: 'Reset your password',
        text: `Reset token: ${token}`,
      },
      'password reset',
    );
  }

  async resetPassword(input: ResetPasswordRequest): Promise<void> {
    const passwordHash = await this.passwords.hash(input.newPassword);
    const tokenHash = this.secretTokens.digest(input.resetToken);
    const now = new Date();

    const user = await this.prisma.$transaction(async (transaction) => {
      const token = await transaction.passwordResetToken.findUnique({
        where: { tokenHash },
        select: {
          id: true,
          userId: true,
          expiresAt: true,
          usedAt: true,
          user: { select: { email: true } },
        },
      });

      if (!token || token.usedAt || token.expiresAt <= now) {
        throw new BadRequestException();
      }

      const claimed = await transaction.passwordResetToken.updateMany({
        where: { id: token.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });

      if (claimed.count !== 1) throw new BadRequestException();

      await transaction.user.update({
        where: { id: token.userId },
        data: { passwordHash },
      });
      await transaction.session.updateMany({
        where: { userId: token.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      await this.retireResetTokens(transaction, token.userId, now);

      return { id: token.userId, email: token.user.email };
    });

    await this.queuePasswordChanged(user.id, user.email);
  }

  async changePassword(
    user: SessionPrincipal,
    input: ChangePasswordRequest,
  ): Promise<void> {
    const stored = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { email: true, passwordHash: true },
    });

    if (!stored) throw new UnauthorizedException();
    if (
      !(await this.passwords.verify(input.currentPassword, stored.passwordHash))
    ) {
      throw new BadRequestException();
    }

    const passwordHash = await this.passwords.hash(input.newPassword);
    const now = new Date();

    await this.prisma.$transaction(async (transaction) => {
      // Only the hash just verified may be replaced. A reset that committed in
      // between already revoked this caller's session, so it must not be
      // overwritten.
      const changed = await transaction.user.updateMany({
        where: { id: user.id, passwordHash: stored.passwordHash },
        data: { passwordHash },
      });
      if (changed.count !== 1) throw new UnauthorizedException();

      await transaction.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await this.retireResetTokens(transaction, user.id, now);
    });

    await this.queuePasswordChanged(user.id, stored.email);
  }

  async isSessionActive(user: SessionPrincipal): Promise<boolean> {
    const session = await this.prisma.session.findFirst({
      where: {
        id: user.sessionId,
        userId: user.id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { user: { select: { role: true } } },
    });

    return session?.user.role === user.role;
  }

  // A reset link requested earlier, or read by someone else, must not
  // outlive the password it was meant to replace.
  private async retireResetTokens(
    transaction: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<void> {
    await transaction.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: now },
    });
  }

  private async issueSession(user: SessionUser): Promise<{
    response: AuthSessionResponse;
    session: {
      id: string;
      userId: string;
      refreshTokenHash: string;
      expiresAt: Date;
    };
  }> {
    const sessionId = randomUUID();
    const authenticatedUser: SessionPrincipal = {
      id: user.id,
      role: user.role,
      sessionId,
    };
    const [access, refresh] = await Promise.all([
      this.tokens.issueAccessToken(authenticatedUser),
      this.tokens.issueRefreshToken(authenticatedUser),
    ]);

    return {
      response: {
        accessToken: access.token,
        refreshToken: refresh.token,
        accessTokenExpiresAt: access.expiresAt.toISOString(),
        user: userResponse(user),
      },
      session: {
        id: sessionId,
        userId: user.id,
        refreshTokenHash: this.secretTokens.digest(refresh.token),
        expiresAt: refresh.expiresAt,
      },
    };
  }

  // Runs after the commit. The job carries only the id; when Redis does not
  // take it, the email is sent from memory as before, so the change never
  // fails because of its email.
  private async queuePasswordChanged(
    userId: string,
    email: string,
  ): Promise<void> {
    try {
      await this.passwordChanged.enqueue(userId);
    } catch (error) {
      this.logger.warn(
        providerErrorLog(error),
        'password change email was not queued; sending it directly',
      );
      this.notify({ to: email, ...PASSWORD_CHANGED_EMAIL }, 'password change');
    }
  }

  // The response does not wait for SMTP. A known address on forgot-password
  // otherwise answered as late as the SMTP time limits allow while an
  // unknown one answered at once, and a slow server could hold a reset or
  // change that had already committed past Heroku's 30 s router limit.
  // MailService waits for the send on shutdown.
  private notify(message: EmailMessage, purpose: string): void {
    this.mail.send(message).catch((error: unknown) => {
      this.logger.error(
        providerErrorLog(error),
        `${purpose} notification was not delivered`,
      );
    });
  }
}
