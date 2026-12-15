import type { PrismaClient } from '@prisma/client';

import { seedManager } from './seed-manager';

const MANAGER_ID = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'manager@example.com';

describe('seedManager', () => {
  const findUnique = jest.fn();
  const create = jest.fn();
  const update = jest.fn();
  const updateMany = jest.fn();
  const $transaction = jest.fn();
  const prisma = {
    user: { findUnique, create, update },
    session: { updateMany },
    $transaction,
  } as unknown as PrismaClient;

  const hash = jest.fn();
  const verify = jest.fn();
  const input = { email: EMAIL, password: 'new-password', hash, verify };

  beforeEach(() => {
    jest.clearAllMocks();
    hash.mockResolvedValue('$argon2id$new');
    update.mockReturnValue('update-user');
    updateMany.mockReturnValue('revoke-sessions');
    $transaction.mockResolvedValue([]);
  });

  it('creates the manager when the email is free', async () => {
    findUnique.mockResolvedValue(null);
    create.mockResolvedValue({ role: 'MANAGER' });

    await expect(seedManager(prisma, input)).resolves.toEqual({
      email: EMAIL,
      role: 'MANAGER',
      password: 'created',
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        email: EMAIL,
        passwordHash: '$argon2id$new',
        firstName: 'Store',
        lastName: 'Manager',
        role: 'MANAGER',
      },
      select: { role: true },
    });
  });

  it('revokes every session when it changes the password', async () => {
    findUnique.mockResolvedValue({
      id: MANAGER_ID,
      role: 'MANAGER',
      passwordHash: '$argon2id$old',
    });
    verify.mockResolvedValue(false);

    await expect(seedManager(prisma, input)).resolves.toMatchObject({
      password: 'changed',
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: MANAGER_ID },
      data: { passwordHash: '$argon2id$new' },
      select: { id: true },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: MANAGER_ID, revokedAt: null },
      data: { revokedAt: expect.any(Date) as Date },
    });
    expect($transaction).toHaveBeenCalledWith([
      'update-user',
      'revoke-sessions',
    ]);
  });

  it('keeps an unchanged password and the sessions signed in with it', async () => {
    findUnique.mockResolvedValue({
      id: MANAGER_ID,
      role: 'MANAGER',
      passwordHash: '$argon2id$old',
    });
    verify.mockResolvedValue(true);

    await expect(seedManager(prisma, input)).resolves.toMatchObject({
      password: 'kept',
    });
    expect(verify).toHaveBeenCalledWith('$argon2id$old', 'new-password');
    expect(hash).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });

  it('refuses to take over a client account that holds the email', async () => {
    findUnique.mockResolvedValue({
      id: MANAGER_ID,
      role: 'CLIENT',
      passwordHash: '$argon2id$client',
    });
    verify.mockResolvedValue(false);

    await expect(seedManager(prisma, input)).rejects.toThrow(
      'SEED_MANAGER_EMAIL belongs to a CLIENT account',
    );
    expect(hash).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });
});
