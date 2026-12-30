import { type ExecutionContext, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';

import type { EnvironmentVariables } from '../config/env.validation';
import { RATE_LIMIT, RATE_LIMITS, type RateLimitName } from './rate-limits';

const reflector = new Reflector();

// The class counts too: a controller can carry the limit for all its routes.
const ruleFor = (context: ExecutionContext) =>
  RATE_LIMITS[
    reflector.getAllAndOverride<RateLimitName>(RATE_LIMIT, [
      context.getHandler(),
      context.getClass(),
    ])
  ];

export const buildThrottlerOptions = (
  config: ConfigService<EnvironmentVariables, true>,
) => {
  return {
    errorMessage: (context: ExecutionContext) => ruleFor(context).message,
    throttlers: [
      {
        // A custom name changes the contract's `Retry-After` header, so every
        // rule shares this throttler instead of having one each.
        name: 'default',
        limit: (context: ExecutionContext) =>
          config.get(ruleFor(context).limit, { infer: true }),
        ttl: (context: ExecutionContext) =>
          config.get(ruleFor(context).window, { infer: true }) * 1000,
      },
    ],
  };
};

@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: buildThrottlerOptions,
    }),
  ],
  exports: [ThrottlerModule],
})
export class RateLimitModule {}
