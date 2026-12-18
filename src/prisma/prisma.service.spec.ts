import type { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';
import { PrismaService } from './prisma.service';

describe('PrismaService', () => {
  const config = {
    get: () => 'postgresql://user:pass@127.0.0.1:1/unreachable',
  } as unknown as ConfigService<EnvironmentVariables, true>;

  // The default format copies the rejected call, argument values included,
  // into the message, and the filter logs that message for every 500.
  it('keeps the arguments of a rejected call out of error messages', () => {
    const prisma = new PrismaService(config) as unknown as {
      _errorFormat: string;
    };

    expect(prisma._errorFormat).toBe('minimal');
  });
});
