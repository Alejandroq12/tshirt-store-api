import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

import type { EnvironmentVariables } from '../config/env.validation';

type Setting<Suffix extends string> = Extract<
  keyof EnvironmentVariables,
  `${string}${Suffix}`
>;

interface RateLimitRule {
  limit: Setting<'_RATE_LIMIT'>;
  window: Setting<'_RATE_TTL_SECONDS'>;
  message: string;
}

export const RATE_LIMITS = {
  login: {
    limit: 'LOGIN_RATE_LIMIT',
    window: 'LOGIN_RATE_TTL_SECONDS',
    message: 'Too many sign-in attempts. Try again later.',
  },
  passwordReset: {
    limit: 'PASSWORD_RESET_RATE_LIMIT',
    window: 'PASSWORD_RESET_RATE_TTL_SECONDS',
    message: 'Too many password-reset requests. Try again later.',
  },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitName = keyof typeof RATE_LIMITS;

export const RATE_LIMIT = 'security:rate-limit';

// Operations under the same rule still count apart: the library keys each count
// by controller and method.
export const RateLimit = (
  name: RateLimitName,
): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(RATE_LIMIT, name), UseGuards(ThrottlerGuard));
