import { RateLimit } from './rate-limits';

export const PasswordResetThrottle = (): MethodDecorator & ClassDecorator =>
  RateLimit('passwordReset');
