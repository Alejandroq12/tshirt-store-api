import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';
import { LoginThrottle } from './login-throttle.decorator';
import { PasswordResetThrottle } from './password-reset-throttle.decorator';
import { buildThrottlerOptions } from './rate-limit.module';

@PasswordResetThrottle()
class Routes {
  @LoginThrottle()
  login(this: void) {}

  @PasswordResetThrottle()
  reset(this: void) {}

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
});
