import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';
import { LoginThrottle } from './login-throttle.decorator';
import { PasswordResetThrottle } from './password-reset-throttle.decorator';
import { buildThrottlerOptions } from './rate-limit.module';
import { RateLimit } from './rate-limits';

@PasswordResetThrottle()
class Routes {
  @LoginThrottle()
  login(this: void) {}

  @PasswordResetThrottle()
  reset(this: void) {}

  @RateLimit('signUp')
  signUp(this: void) {}

  @RateLimit('changePassword')
  change(this: void) {}

  @RateLimit('payment')
  pay(this: void) {}

  @RateLimit('upload')
  upload(this: void) {}

  // Takes the limit of its class.
  bare(this: void) {}
}

const contextOf = (route: keyof Routes) =>
  ({
    getHandler: () => Routes.prototype[route],
    getClass: () => Routes,
  }) as unknown as ExecutionContext;

const VALUES: Partial<EnvironmentVariables> = {
  LOGIN_RATE_LIMIT: 10,
  LOGIN_RATE_TTL_SECONDS: 60,
  PASSWORD_RESET_RATE_LIMIT: 5,
  PASSWORD_RESET_RATE_TTL_SECONDS: 900,
  SIGN_UP_RATE_LIMIT: 11,
  SIGN_UP_RATE_TTL_SECONDS: 3600,
  CHANGE_PASSWORD_RATE_LIMIT: 6,
  CHANGE_PASSWORD_RATE_TTL_SECONDS: 901,
  PAYMENT_RATE_LIMIT: 30,
  PAYMENT_RATE_TTL_SECONDS: 902,
  UPLOAD_RATE_LIMIT: 60,
  UPLOAD_RATE_TTL_SECONDS: 903,
};

const options = buildThrottlerOptions({
  get: (key: keyof EnvironmentVariables) => VALUES[key],
} as unknown as ConfigService<EnvironmentVariables, true>);
const [throttler] = options.throttlers;

describe('buildThrottlerOptions', () => {
  it('configures exactly one throttler, named default', () => {
    expect(options.throttlers).toHaveLength(1);
    expect(throttler.name).toBe('default');
  });

  // The windows are configured in seconds and the library wants milliseconds.
  it.each([
    ['login', 10, 60_000, 'Too many sign-in attempts. Try again later.'],
    ['reset', 5, 900_000, 'Too many password-reset requests. Try again later.'],
    ['signUp', 11, 3_600_000, 'Too many new accounts. Try again later.'],
    ['change', 6, 901_000, 'Too many password changes. Try again later.'],
    ['pay', 30, 902_000, 'Too many payment requests. Try again later.'],
    ['upload', 60, 903_000, 'Too many image uploads. Try again later.'],
    ['bare', 5, 900_000, 'Too many password-reset requests. Try again later.'],
  ] as const)(
    'gives %s its own configured limit, window and message',
    (route, limit, ttl, message) => {
      const context = contextOf(route);

      expect(throttler.limit(context)).toBe(limit);
      expect(throttler.ttl(context)).toBe(ttl);
      expect(options.errorMessage(context)).toBe(message);
    },
  );

  it.each([
    ['login', '203.0.113.7'],
    ['reset', '203.0.113.7'],
    ['signUp', '203.0.113.7'],
    ['change', 'user-1'],
    ['pay', 'user-1'],
    ['upload', 'user-1'],
  ] as const)('counts %s by %s', (route, tracker) => {
    const request = { ip: '203.0.113.7', user: { id: 'user-1' } };

    expect(options.getTracker(request, contextOf(route))).toBe(tracker);
  });

  it('falls back to the address when a rule by user has no user', () => {
    expect(options.getTracker({ ip: '203.0.113.7' }, contextOf('pay'))).toBe(
      '203.0.113.7',
    );
  });
});
