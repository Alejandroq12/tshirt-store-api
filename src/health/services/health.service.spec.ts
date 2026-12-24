import { Logger, ServiceUnavailableException } from '@nestjs/common';

import type { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_TIMEOUT_MS, HealthService } from './health.service';

describe('HealthService', () => {
  const queryRaw = jest.fn();
  const health = new HealthService({
    $queryRaw: queryRaw,
  } as unknown as PrismaService);
  const warn = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);

  beforeEach(() => {
    queryRaw.mockReset();
    warn.mockClear();
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('is ok when PostgreSQL answers', async () => {
    queryRaw.mockResolvedValue([{ '?column?': 1 }]);

    await expect(health.check()).resolves.toEqual({ status: 'ok' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('is unavailable when PostgreSQL fails, and logs the code without the message', async () => {
    queryRaw.mockRejectedValue(
      Object.assign(new Error("Can't reach db.internal:5432"), {
        code: 'P1001',
      }),
    );

    await expect(health.check()).rejects.toThrow(ServiceUnavailableException);
    expect(warn.mock.calls).toEqual([
      [{ error: 'Error', code: 'P1001' }, 'health check failed'],
    ]);
  });

  it('is unavailable when PostgreSQL does not answer in time', async () => {
    jest.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => undefined));

    const checked = expect(health.check()).rejects.toThrow(
      ServiceUnavailableException,
    );
    await jest.advanceTimersByTimeAsync(DATABASE_TIMEOUT_MS);
    await checked;

    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });
});
