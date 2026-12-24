import { type ExecutionContext, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';

import type { EnvironmentVariables } from '../config/env.validation';
import { IS_LOGIN_THROTTLE } from './login-throttle.decorator';

const reflector = new Reflector();

const isLogin = (context: ExecutionContext): boolean =>
  reflector.get<boolean | undefined>(
    IS_LOGIN_THROTTLE,
    context.getHandler(),
  ) === true;

export const buildThrottlerOptions = (
  config: ConfigService<EnvironmentVariables, true>,
) => {
  const login = {
    limit: config.get('LOGIN_RATE_LIMIT', { infer: true }),
    ttl: config.get('LOGIN_RATE_TTL_SECONDS', { infer: true }) * 1000,
    message: 'Too many sign-in attempts. Try again later.',
  };
  const passwordReset = {
    limit: config.get('PASSWORD_RESET_RATE_LIMIT', { infer: true }),
    ttl: config.get('PASSWORD_RESET_RATE_TTL_SECONDS', { infer: true }) * 1000,
    message: 'Too many password-reset requests. Try again later.',
  };
  const ruleFor = (context: ExecutionContext) =>
    isLogin(context) ? login : passwordReset;

  return {
    errorMessage: (context: ExecutionContext) => ruleFor(context).message,
    throttlers: [
      {
        // A custom name changes the contract's `Retry-After` header, so both
        // rules share this throttler instead of having one each. The library
        // still counts every operation apart.
        name: 'default',
        limit: (context: ExecutionContext) => ruleFor(context).limit,
        ttl: (context: ExecutionContext) => ruleFor(context).ttl,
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
