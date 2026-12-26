import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';

import type { EnvironmentVariables } from '../config/env.validation';
import { withQueryTimeout } from './query-timeout';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(config: ConfigService<EnvironmentVariables, true>) {
    // The default format copies a rejected call, argument values such as an
    // email or a password hash included, into the error message, and the
    // problem filter logs that message for every 500.
    super({
      datasourceUrl: withQueryTimeout(
        config.get('DATABASE_URL', { infer: true }),
      ),
      errorFormat: 'minimal',
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
