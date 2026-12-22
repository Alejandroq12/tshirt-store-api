import {
  BadRequestException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UserRole } from '@prisma/client';

import type { EnvironmentVariables } from '../../config/env.validation';
import type { MailService } from '../../mail/mail.service';
import type { PasswordChangedProducer } from '../../notifications/password-changed/password-changed.producer';
import type { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from './auth.service';
import type { PasswordService } from './password.service';
import type { SecretTokenService } from './secret-token.service';
import type { TokenService } from './token.service';

const NOW = new Date('2026-08-28T12:00:00.000Z');
const ACCESS_EXPIRY = new Date('2026-08-28T12:15:00.000Z');
const REFRESH_EXPIRY = new Date('2026-09-27T12:00:00.000Z');

const USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'ana@example.com',
  passwordHash: 'stored-hash',
  firstName: 'Ana',
  lastName: 'Rivera',
  role: UserRole.CLIENT,
};

describe('AuthService', () => {
  const userFindUnique = jest.fn();
  const userCreate = jest.fn();
  const userUpdate = jest.fn();
  const userUpdateMany = jest.fn();
  const queryRaw = jest.fn();
  const sessionCreate = jest.fn();
  const sessionFindFirst = jest.fn();
  const sessionUpdateMany = jest.fn();
  const resetCreate = jest.fn();
  const resetFindUnique = jest.fn();
  const resetUpdateMany = jest.fn();
  const transaction = {
    $queryRaw: queryRaw,
    user: {
      create: userCreate,
      update: userUpdate,
      updateMany: userUpdateMany,
    },
    session: { create: sessionCreate, updateMany: sessionUpdateMany },
    passwordResetToken: {
      findUnique: resetFindUnique,
      updateMany: resetUpdateMany,
    },
  };
  const runTransaction = jest.fn(
    async (callback: (client: typeof transaction) => Promise<unknown>) =>
      callback(transaction),
  );
  const prisma = {
    user: { findUnique: userFindUnique },
    session: {
      create: sessionCreate,
      findFirst: sessionFindFirst,
      updateMany: sessionUpdateMany,
    },
    passwordResetToken: { create: resetCreate },
    $transaction: runTransaction,
  } as unknown as PrismaService;

  const hash = jest.fn();
  const verify = jest.fn();
  const passwords = { hash, verify } as unknown as PasswordService;
  const generate = jest.fn();
  const digest = jest.fn();
  const secretTokens = {
    generate,
    digest,
  } as unknown as SecretTokenService;
  const issueAccessToken = jest.fn();
  const issueRefreshToken = jest.fn();
  const verifyRefreshToken = jest.fn();
  const tokens = {
    issueAccessToken,
    issueRefreshToken,
    verifyRefreshToken,
  } as unknown as TokenService;
  const send = jest.fn();
  const mail = { send } as unknown as MailService;
  const enqueue = jest.fn();
  const passwordChanged = { enqueue } as unknown as PasswordChangedProducer;

  const serviceWith = (ttl = '1h') =>
    new AuthService(
      prisma,
      passwords,
      secretTokens,
      tokens,
      mail,
      passwordChanged,
      {
        get: () => ttl,
      } as unknown as ConfigService<EnvironmentVariables, true>,
    );

  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    hash.mockResolvedValue('new-hash');
    verify.mockResolvedValue(true);
    generate.mockReturnValue('reset-token');
    digest.mockImplementation((value: string) => `hash:${value}`);
    issueAccessToken.mockResolvedValue({
      token: 'access-token',
      expiresAt: ACCESS_EXPIRY,
    });
    issueRefreshToken.mockResolvedValue({
      token: 'refresh-token',
      expiresAt: REFRESH_EXPIRY,
    });
    verifyRefreshToken.mockResolvedValue({
      sub: USER.id,
      sid: '22222222-2222-4222-8222-222222222222',
    });
    userCreate.mockResolvedValue(USER);
    userUpdate.mockResolvedValue(USER);
    userUpdateMany.mockResolvedValue({ count: 1 });
    queryRaw.mockResolvedValue([{ password_hash: USER.passwordHash }]);
    sessionCreate.mockResolvedValue(undefined);
    sessionUpdateMany.mockResolvedValue({ count: 1 });
    resetCreate.mockResolvedValue(undefined);
    resetUpdateMany.mockResolvedValue({ count: 1 });
    send.mockResolvedValue(undefined);
    enqueue.mockResolvedValue(undefined);
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  it('creates a client and its session atomically on sign-up', async () => {
    const response = await serviceWith().signUp({
      email: 'ANA@EXAMPLE.COM',
      password: 'example-password',
      firstName: 'Ana',
      lastName: 'Rivera',
    });

    expect(response).toEqual({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      accessTokenExpiresAt: ACCESS_EXPIRY.toISOString(),
      user: {
        id: response.user.id,
        email: 'ana@example.com',
        firstName: 'Ana',
        lastName: 'Rivera',
        role: 'client',
      },
    });
    expect(userCreate).toHaveBeenCalledWith({
      data: {
        id: response.user.id,
        email: 'ana@example.com',
        firstName: 'Ana',
        lastName: 'Rivera',
        passwordHash: 'new-hash',
        role: UserRole.CLIENT,
      },
    });
    const sessionCall = (
      sessionCreate.mock.calls as Array<
        [
          {
            data: {
              id: string;
              userId: string;
              refreshTokenHash: string;
              expiresAt: Date;
            };
          },
        ]
      >
    )[0][0];
    expect(sessionCall.data.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionCall.data).toEqual({
      id: sessionCall.data.id,
      userId: response.user.id,
      refreshTokenHash: 'hash:refresh-token',
      expiresAt: REFRESH_EXPIRY,
    });
  });

  it('propagates a duplicate email constraint for the global 409 mapping', async () => {
    const duplicate = new Prisma.PrismaClientKnownRequestError(
      'database constraint failed',
      { code: 'P2002', clientVersion: '6.19.3' },
    );
    userCreate.mockRejectedValue(duplicate);

    await expect(
      serviceWith().signUp({
        email: USER.email,
        password: 'example-password',
        firstName: 'Ana',
        lastName: 'Rivera',
      }),
    ).rejects.toBe(duplicate);
  });

  it('measures a sign-up email after lowercasing it, as the column stores it', async () => {
    // A valid 254-code-point address the DTO accepts; U+0130 lowercases to
    // two code points, so it becomes 286.
    const domain = `${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.${'e'.repeat(25)}.com`;
    const email = `${'\u0130'.repeat(32)}@${domain}`;
    expect([...email]).toHaveLength(254);

    await expect(
      serviceWith().signUp({
        email,
        password: 'example-password',
        firstName: 'Ana',
        lastName: 'Rivera',
      }),
    ).rejects.toMatchObject({
      problem: { status: 422, errors: [{ field: 'email' }] },
    });
    expect(hash).not.toHaveBeenCalled();
    expect(userCreate).not.toHaveBeenCalled();
  });

  it('logs a manager in and stores a new session', async () => {
    userFindUnique.mockResolvedValue({ ...USER, role: UserRole.MANAGER });

    const response = await serviceWith().login({
      email: 'ANA@EXAMPLE.COM',
      password: 'example-password',
    });

    expect(verify).toHaveBeenCalledWith('example-password', 'stored-hash');
    expect(response.user.role).toBe('manager');
    expect(sessionCreate).toHaveBeenCalledTimes(1);
  });

  it('returns the same unauthorized result for an unknown email', async () => {
    userFindUnique.mockResolvedValue(null);

    await expect(
      serviceWith().login({
        email: 'missing@example.com',
        password: 'example-password',
      }),
    ).rejects.toThrow(UnauthorizedException);

    expect(hash).toHaveBeenCalledWith('example-password');
    expect(verify).not.toHaveBeenCalled();
  });

  it('rejects an incorrect password', async () => {
    userFindUnique.mockResolvedValue(USER);
    verify.mockResolvedValue(false);

    await expect(
      serviceWith().login({
        email: USER.email,
        password: 'wrong-password',
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(sessionCreate).not.toHaveBeenCalled();
  });

  it('checks the verified hash under a share lock before storing the session', async () => {
    userFindUnique.mockResolvedValue(USER);

    await serviceWith().login({
      email: USER.email,
      password: 'example-password',
    });

    const [lock] = queryRaw.mock.calls[0] as [Prisma.Sql];
    expect(lock.strings.join('')).toContain(
      'SELECT password_hash FROM users WHERE id = ',
    );
    expect(lock.strings.join('')).toContain('FOR SHARE');
    expect(lock.values).toEqual([USER.id]);
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      sessionCreate.mock.invocationCallOrder[0],
    );
  });

  it('refuses a login whose password changed after it was verified', async () => {
    userFindUnique.mockResolvedValue(USER);
    queryRaw.mockResolvedValue([{ password_hash: 'reset-hash' }]);

    await expect(
      serviceWith().login({
        email: USER.email,
        password: 'example-password',
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(sessionCreate).not.toHaveBeenCalled();
  });

  it('revokes only the current session on logout', async () => {
    await serviceWith().logout({
      id: USER.id,
      role: UserRole.CLIENT,
      sessionId: '22222222-2222-4222-8222-222222222222',
    });

    expect(sessionUpdateMany).toHaveBeenCalledWith({
      where: {
        id: '22222222-2222-4222-8222-222222222222',
        userId: USER.id,
        revokedAt: null,
      },
      data: { revokedAt: NOW },
    });
  });

  it('refreshes only the access token for a live matching session', async () => {
    sessionFindFirst.mockResolvedValue({
      user: { id: USER.id, role: UserRole.CLIENT },
    });

    const response = await serviceWith().refreshAccessToken('refresh-token');

    expect(response).toEqual({
      accessToken: 'access-token',
      accessTokenExpiresAt: ACCESS_EXPIRY.toISOString(),
    });
    expect(response).not.toHaveProperty('refreshToken');
    expect(sessionCreate).not.toHaveBeenCalled();
    const refreshQuery = (
      sessionFindFirst.mock.calls as Array<[{ where: unknown }]>
    )[0][0];
    expect(refreshQuery.where).toEqual({
      id: '22222222-2222-4222-8222-222222222222',
      userId: USER.id,
      refreshTokenHash: 'hash:refresh-token',
      revokedAt: null,
      expiresAt: { gt: NOW },
    });
  });

  it('issues the refreshed access token from the stored role and the token session', async () => {
    sessionFindFirst.mockResolvedValue({
      user: { id: USER.id, role: UserRole.MANAGER },
    });

    await serviceWith().refreshAccessToken('refresh-token');

    expect(issueAccessToken).toHaveBeenCalledWith({
      id: USER.id,
      role: UserRole.MANAGER,
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
  });

  it('rejects a refresh token without a live matching session', async () => {
    sessionFindFirst.mockResolvedValue(null);

    await expect(
      serviceWith().refreshAccessToken('refresh-token'),
    ).rejects.toThrow(UnauthorizedException);
    expect(issueAccessToken).not.toHaveBeenCalled();
  });

  it('rejects an unverifiable refresh token before looking up any session', async () => {
    verifyRefreshToken.mockRejectedValue(new UnauthorizedException());

    await expect(
      serviceWith().refreshAccessToken('refresh-token'),
    ).rejects.toThrow(UnauthorizedException);
    expect(sessionFindFirst).not.toHaveBeenCalled();
    expect(issueAccessToken).not.toHaveBeenCalled();
  });

  it('creates and emails a hashed reset token for an existing user', async () => {
    userFindUnique.mockResolvedValue({ id: USER.id, email: USER.email });

    await serviceWith().forgotPassword('ANA@EXAMPLE.COM');

    expect(resetCreate).toHaveBeenCalledWith({
      data: {
        userId: USER.id,
        tokenHash: 'hash:reset-token',
        expiresAt: new Date('2026-08-28T13:00:00.000Z'),
      },
    });
    expect(send).toHaveBeenCalledWith({
      to: USER.email,
      subject: 'Reset your password',
      text: 'Reset token: reset-token',
    });
  });

  it('looks an account up by its lowercased email on login and reset', async () => {
    userFindUnique.mockResolvedValue(USER);
    await serviceWith().login({
      email: 'Ana@Example.COM',
      password: 'example-password',
    });
    await serviceWith().forgotPassword('Ana@Example.COM');

    const lookups = (
      userFindUnique.mock.calls as Array<[{ where: { email: string } }]>
    ).map(([query]) => query.where);
    expect(lookups).toEqual([
      { email: 'ana@example.com' },
      { email: 'ana@example.com' },
    ]);
  });

  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['15m', 900_000],
    ['2h', 7_200_000],
    ['1d', 86_400_000],
    ['1w', 604_800_000],
    ['1y', 31_536_000_000],
  ])(
    'expires a reset token issued with a %s TTL that long after now',
    async (ttl, milliseconds) => {
      userFindUnique.mockResolvedValue({ id: USER.id, email: USER.email });

      await serviceWith(ttl).forgotPassword(USER.email);

      expect(resetCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          expiresAt: new Date(NOW.getTime() + milliseconds),
        }) as object,
      });
    },
  );

  it('reveals nothing and sends nothing for an unknown reset email', async () => {
    userFindUnique.mockResolvedValue(null);

    await expect(
      serviceWith().forgotPassword('missing@example.com'),
    ).resolves.toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('uses a reset token once, changes the password, and revokes all sessions', async () => {
    resetFindUnique.mockResolvedValue({
      id: '33333333-3333-4333-8333-333333333333',
      userId: USER.id,
      expiresAt: new Date('2026-08-28T13:00:00.000Z'),
      usedAt: null,
      user: { email: USER.email },
    });

    await serviceWith().resetPassword({
      resetToken: 'reset-token',
      newPassword: 'replacement-password',
    });

    expect(resetUpdateMany).toHaveBeenCalledWith({
      where: {
        id: '33333333-3333-4333-8333-333333333333',
        usedAt: null,
        expiresAt: { gt: NOW },
      },
      data: { usedAt: NOW },
    });
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: USER.id },
      data: { passwordHash: 'new-hash' },
    });
    expect(sessionUpdateMany).toHaveBeenCalledWith({
      where: { userId: USER.id, revokedAt: null },
      data: { revokedAt: NOW },
    });
    expect(resetUpdateMany).toHaveBeenCalledWith({
      where: { userId: USER.id, usedAt: null },
      data: { usedAt: NOW },
    });
    expect(enqueue).toHaveBeenCalledWith(USER.id);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    [
      'used',
      {
        id: 'token-id',
        userId: USER.id,
        expiresAt: new Date('2026-08-28T13:00:00.000Z'),
        usedAt: NOW,
        user: { email: USER.email },
      },
    ],
    [
      'expired',
      {
        id: 'token-id',
        userId: USER.id,
        expiresAt: new Date('2026-08-28T11:59:59.000Z'),
        usedAt: null,
        user: { email: USER.email },
      },
    ],
  ])('rejects a %s reset token', async (_label, token) => {
    resetFindUnique.mockResolvedValue(token);

    await expect(
      serviceWith().resetPassword({
        resetToken: 'reset-token',
        newPassword: 'replacement-password',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(userUpdate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a reset token that expires at this very instant without claiming it', async () => {
    resetFindUnique.mockResolvedValue({
      id: 'token-id',
      userId: USER.id,
      expiresAt: new Date('2026-08-28T12:00:00.000Z'),
      usedAt: null,
      user: { email: USER.email },
    });

    await expect(
      serviceWith().resetPassword({
        resetToken: 'reset-token',
        newPassword: 'replacement-password',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(resetUpdateMany).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('rejects a reset token another request claimed first', async () => {
    resetFindUnique.mockResolvedValue({
      id: 'token-id',
      userId: USER.id,
      expiresAt: new Date('2026-08-28T13:00:00.000Z'),
      usedAt: null,
      user: { email: USER.email },
    });
    resetUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      serviceWith().resetPassword({
        resetToken: 'reset-token',
        newPassword: 'replacement-password',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(userUpdate).not.toHaveBeenCalled();
    expect(sessionUpdateMany).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('changes a password, revokes every session, and queues the email', async () => {
    userFindUnique.mockResolvedValue({
      email: USER.email,
      passwordHash: USER.passwordHash,
    });

    await serviceWith().changePassword(
      {
        id: USER.id,
        role: UserRole.CLIENT,
        sessionId: '22222222-2222-4222-8222-222222222222',
      },
      {
        currentPassword: 'example-password',
        newPassword: 'replacement-password',
      },
    );

    expect(userUpdateMany).toHaveBeenCalledWith({
      where: { id: USER.id, passwordHash: USER.passwordHash },
      data: { passwordHash: 'new-hash' },
    });
    expect(sessionUpdateMany).toHaveBeenCalledWith({
      where: { userId: USER.id, revokedAt: null },
      data: { revokedAt: NOW },
    });
    expect(resetUpdateMany).toHaveBeenCalledWith({
      where: { userId: USER.id, usedAt: null },
      data: { usedAt: NOW },
    });
    expect(enqueue).toHaveBeenCalledWith(USER.id);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses to overwrite a password reset that committed during the change', async () => {
    userFindUnique.mockResolvedValue({
      email: USER.email,
      passwordHash: USER.passwordHash,
    });
    userUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      serviceWith().changePassword(
        {
          id: USER.id,
          role: UserRole.CLIENT,
          sessionId: '22222222-2222-4222-8222-222222222222',
        },
        {
          currentPassword: 'example-password',
          newPassword: 'replacement-password',
        },
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(sessionUpdateMany).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects an incorrect current password without changing anything', async () => {
    userFindUnique.mockResolvedValue({
      email: USER.email,
      passwordHash: USER.passwordHash,
    });
    verify.mockResolvedValue(false);

    await expect(
      serviceWith().changePassword(
        {
          id: USER.id,
          role: UserRole.CLIENT,
          sessionId: '22222222-2222-4222-8222-222222222222',
        },
        {
          currentPassword: 'wrong-password',
          newPassword: 'replacement-password',
        },
      ),
    ).rejects.toThrow(BadRequestException);
    expect(userUpdateMany).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a password change for a missing user', async () => {
    userFindUnique.mockResolvedValue(null);

    await expect(
      serviceWith().changePassword(
        {
          id: USER.id,
          role: UserRole.CLIENT,
          sessionId: '22222222-2222-4222-8222-222222222222',
        },
        {
          currentPassword: 'example-password',
          newPassword: 'replacement-password',
        },
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  describe('when the mail server does not answer', () => {
    const SESSION = {
      id: USER.id,
      role: UserRole.CLIENT,
      sessionId: '22222222-2222-4222-8222-222222222222',
    };

    // A send that never settles stands in for SMTP stalling up to its time
    // limits; each operation must answer without waiting for it.
    beforeEach(() => {
      send.mockReturnValue(new Promise<void>(() => undefined));
    });

    it('answers forgot-password for a known address without waiting', async () => {
      userFindUnique.mockResolvedValue({ id: USER.id, email: USER.email });

      await expect(
        serviceWith().forgotPassword(USER.email),
      ).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('answers a committed reset without waiting', async () => {
      resetFindUnique.mockResolvedValue({
        id: '33333333-3333-4333-8333-333333333333',
        userId: USER.id,
        expiresAt: new Date('2026-08-28T13:00:00.000Z'),
        usedAt: null,
        user: { email: USER.email },
      });

      await expect(
        serviceWith().resetPassword({
          resetToken: 'reset-token',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(enqueue).toHaveBeenCalledWith(USER.id);
    });

    it('answers a committed password change without waiting', async () => {
      userFindUnique.mockResolvedValue({
        email: USER.email,
        passwordHash: USER.passwordHash,
      });

      await expect(
        serviceWith().changePassword(SESSION, {
          currentPassword: 'example-password',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(enqueue).toHaveBeenCalledWith(USER.id);
    });
  });

  describe('when the email cannot be sent', () => {
    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('still records the reset token on forgot-password', async () => {
      userFindUnique.mockResolvedValue({ id: USER.id, email: USER.email });
      send.mockRejectedValue(new Error('mail provider unavailable'));

      await expect(
        serviceWith().forgotPassword(USER.email),
      ).resolves.toBeUndefined();
      expect(resetCreate).toHaveBeenCalledWith({
        data: {
          userId: USER.id,
          tokenHash: 'hash:reset-token',
          expiresAt: new Date('2026-08-28T13:00:00.000Z'),
        },
      });
    });

    it('logs the SMTP failure by code, without the quoted recipient', async () => {
      const logError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      userFindUnique.mockResolvedValue({ id: USER.id, email: USER.email });
      send.mockRejectedValue(
        Object.assign(
          new Error(`550 5.1.1 <${USER.email}>: Recipient address rejected`),
          { code: 'EENVELOPE', responseCode: 550 },
        ),
      );

      await serviceWith().forgotPassword(USER.email);

      expect(logError).toHaveBeenCalledWith(
        { error: 'Error', code: 'EENVELOPE', responseCode: 550 },
        'password reset notification was not delivered',
      );
      expect(JSON.stringify(logError.mock.calls)).not.toContain(USER.email);
    });

    it('keeps a committed reset when the rejection is not an Error', async () => {
      resetFindUnique.mockResolvedValue({
        id: '33333333-3333-4333-8333-333333333333',
        userId: USER.id,
        expiresAt: new Date('2026-08-28T13:00:00.000Z'),
        usedAt: null,
        user: { email: USER.email },
      });
      send.mockRejectedValue('mail provider unavailable');

      await expect(
        serviceWith().resetPassword({
          resetToken: 'reset-token',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(userUpdate).toHaveBeenCalledWith({
        where: { id: USER.id },
        data: { passwordHash: 'new-hash' },
      });
      expect(sessionUpdateMany).toHaveBeenCalledWith({
        where: { userId: USER.id, revokedAt: null },
        data: { revokedAt: NOW },
      });
    });

    it('keeps a committed password change', async () => {
      userFindUnique.mockResolvedValue({
        email: USER.email,
        passwordHash: USER.passwordHash,
      });
      send.mockRejectedValue(new Error('mail provider unavailable'));

      await expect(
        serviceWith().changePassword(
          {
            id: USER.id,
            role: UserRole.CLIENT,
            sessionId: '22222222-2222-4222-8222-222222222222',
          },
          {
            currentPassword: 'example-password',
            newPassword: 'replacement-password',
          },
        ),
      ).resolves.toBeUndefined();
      expect(userUpdateMany).toHaveBeenCalledWith({
        where: { id: USER.id, passwordHash: USER.passwordHash },
        data: { passwordHash: 'new-hash' },
      });
      expect(sessionUpdateMany).toHaveBeenCalledWith({
        where: { userId: USER.id, revokedAt: null },
        data: { revokedAt: NOW },
      });
    });
  });

  describe('when Redis does not take the password-changed job', () => {
    const SESSION = {
      id: USER.id,
      role: UserRole.CLIENT,
      sessionId: '22222222-2222-4222-8222-222222222222',
    };

    beforeEach(() => {
      enqueue.mockRejectedValue(new Error('enqueue timed out'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('sends the email directly after a reset', async () => {
      resetFindUnique.mockResolvedValue({
        id: '33333333-3333-4333-8333-333333333333',
        userId: USER.id,
        expiresAt: new Date('2026-08-28T13:00:00.000Z'),
        usedAt: null,
        user: { email: USER.email },
      });

      await expect(
        serviceWith().resetPassword({
          resetToken: 'reset-token',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(enqueue).toHaveBeenCalledWith(USER.id);
      expect(send).toHaveBeenCalledWith({
        to: USER.email,
        subject: 'Your password was changed',
        text: 'Your T-Shirt Store password was changed.',
      });
    });

    it('sends the email directly after a change', async () => {
      userFindUnique.mockResolvedValue({
        email: USER.email,
        passwordHash: USER.passwordHash,
      });

      await expect(
        serviceWith().changePassword(SESSION, {
          currentPassword: 'example-password',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: USER.email,
          subject: 'Your password was changed',
        }),
      );
    });

    it('logs the queue failure without the address', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      userFindUnique.mockResolvedValue({
        email: USER.email,
        passwordHash: USER.passwordHash,
      });

      await serviceWith().changePassword(SESSION, {
        currentPassword: 'example-password',
        newPassword: 'replacement-password',
      });

      expect(warn).toHaveBeenCalledWith(
        { error: 'Error' },
        'password change email was not queued; sending it directly',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(USER.email);
    });

    it('keeps a committed change when the direct send also fails', async () => {
      userFindUnique.mockResolvedValue({
        email: USER.email,
        passwordHash: USER.passwordHash,
      });
      send.mockRejectedValue(new Error('mail provider unavailable'));

      await expect(
        serviceWith().changePassword(SESSION, {
          currentPassword: 'example-password',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(userUpdateMany).toHaveBeenCalledWith({
        where: { id: USER.id, passwordHash: USER.passwordHash },
        data: { passwordHash: 'new-hash' },
      });
    });

    it('does not wait for a direct send that stalls', async () => {
      userFindUnique.mockResolvedValue({
        email: USER.email,
        passwordHash: USER.passwordHash,
      });
      send.mockReturnValue(new Promise<void>(() => undefined));

      await expect(
        serviceWith().changePassword(SESSION, {
          currentPassword: 'example-password',
          newPassword: 'replacement-password',
        }),
      ).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('accepts only a live session whose stored role still matches', async () => {
    sessionFindFirst.mockResolvedValue({ user: { role: UserRole.CLIENT } });
    const user = {
      id: USER.id,
      role: UserRole.CLIENT,
      sessionId: '22222222-2222-4222-8222-222222222222',
    };

    await expect(serviceWith().isSessionActive(user)).resolves.toBe(true);

    sessionFindFirst.mockResolvedValue({ user: { role: UserRole.MANAGER } });
    await expect(serviceWith().isSessionActive(user)).resolves.toBe(false);

    sessionFindFirst.mockResolvedValue(null);
    await expect(serviceWith().isSessionActive(user)).resolves.toBe(false);
  });

  it('looks up an active session by id, owner, revocation and expiry', async () => {
    sessionFindFirst.mockResolvedValue({ user: { role: UserRole.CLIENT } });

    await serviceWith().isSessionActive({
      id: USER.id,
      role: UserRole.CLIENT,
      sessionId: '22222222-2222-4222-8222-222222222222',
    });

    const activeQuery = (
      sessionFindFirst.mock.calls as Array<[{ where: unknown }]>
    )[0][0];
    expect(activeQuery.where).toEqual({
      id: '22222222-2222-4222-8222-222222222222',
      userId: USER.id,
      revokedAt: null,
      expiresAt: { gt: NOW },
    });
  });

  it('rejects an invalid reset-token duration', () => {
    expect(() => serviceWith('one hour')).toThrow('Invalid duration');
    expect(() => serviceWith(`${Number.MAX_SAFE_INTEGER}y`)).toThrow(
      'Invalid duration',
    );
  });
});
