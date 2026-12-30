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
  // By address when nobody is signed in yet, which people behind one network
  // share; by user everywhere else.
  per: 'address' | 'user';
}

export const RATE_LIMITS = {
  login: {
    limit: 'LOGIN_RATE_LIMIT',
    window: 'LOGIN_RATE_TTL_SECONDS',
    message: 'Too many sign-in attempts. Try again later.',
    per: 'address',
  },
  passwordReset: {
    limit: 'PASSWORD_RESET_RATE_LIMIT',
    window: 'PASSWORD_RESET_RATE_TTL_SECONDS',
    message: 'Too many password-reset requests. Try again later.',
    per: 'address',
  },
  signUp: {
    limit: 'SIGN_UP_RATE_LIMIT',
    window: 'SIGN_UP_RATE_TTL_SECONDS',
    message: 'Too many new accounts. Try again later.',
    per: 'address',
  },
  changePassword: {
    limit: 'CHANGE_PASSWORD_RATE_LIMIT',
    window: 'CHANGE_PASSWORD_RATE_TTL_SECONDS',
    message: 'Too many password changes. Try again later.',
    per: 'user',
  },
  payment: {
    limit: 'PAYMENT_RATE_LIMIT',
    window: 'PAYMENT_RATE_TTL_SECONDS',
    message: 'Too many payment requests. Try again later.',
    per: 'user',
  },
  upload: {
    limit: 'UPLOAD_RATE_LIMIT',
    window: 'UPLOAD_RATE_TTL_SECONDS',
    message: 'Too many image uploads. Try again later.',
    per: 'user',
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
