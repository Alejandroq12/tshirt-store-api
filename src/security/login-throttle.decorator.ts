import { RateLimit } from './rate-limits';

export const LoginThrottle = (): MethodDecorator => RateLimit('login');
