import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

import { providerErrorLog } from '../../logging/provider-error';
import { PrismaService } from '../../prisma/prisma.service';
import type { HealthResponse } from '../types/health.types';

// A monitor needs an answer even while PostgreSQL hangs without refusing.
export const DATABASE_TIMEOUT_MS = 2_000;

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(private readonly prisma: PrismaService) {}

  // PostgreSQL only: no operation works without it, while an outage of Redis,
  // Stripe, S3 or SMTP leaves the catalogue, carts and orders working.
  async check(): Promise<HealthResponse> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('database timed out')),
        DATABASE_TIMEOUT_MS,
      );
    });

    try {
      await Promise.race([this.prisma.$queryRaw`SELECT 1`, timeout]);
      return { status: 'ok' };
    } catch (error) {
      this.logger.warn(providerErrorLog(error), 'health check failed');
      throw new ServiceUnavailableException();
    } finally {
      clearTimeout(timer);
    }
  }
}
