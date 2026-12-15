import type { PrismaClient, UserRole } from '@prisma/client';

export interface SeedManagerInput {
  email: string;
  password: string;
  hash: (password: string) => Promise<string>;
  verify: (passwordHash: string, password: string) => Promise<boolean>;
}

export interface SeededManager {
  email: string;
  role: UserRole;
  password: 'created' | 'kept' | 'changed';
}

export async function seedManager(
  prisma: PrismaClient,
  { email, password, hash, verify }: SeedManagerInput,
): Promise<SeededManager> {
  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true, role: true, passwordHash: true },
  });

  if (!existing) {
    const created = await prisma.user.create({
      data: {
        email,
        passwordHash: await hash(password),
        firstName: 'Store',
        lastName: 'Manager',
        role: 'MANAGER',
      },
      select: { role: true },
    });
    return { email, role: created.role, password: 'created' };
  }

  // A fresh hash on every rerun would count as a password change and sign
  // the manager out each time, so an unchanged password is left alone.
  if (await verify(existing.passwordHash, password)) {
    return { email, role: existing.role, password: 'kept' };
  }

  // A changed password revokes every session, as a change through the API
  // does, so rerunning the seed with a new password locks out a leaked one.
  const passwordHash = await hash(password);
  await prisma.$transaction([
    prisma.user.update({
      where: { id: existing.id },
      data: { passwordHash },
      select: { id: true },
    }),
    prisma.session.updateMany({
      where: { userId: existing.id, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  ]);

  return { email, role: existing.role, password: 'changed' };
}
