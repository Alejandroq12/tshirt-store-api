import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

export const IS_LOGIN_THROTTLE = 'security:login-throttle';

export const LoginThrottle = (): MethodDecorator =>
  applyDecorators(
    SetMetadata(IS_LOGIN_THROTTLE, true),
    UseGuards(ThrottlerGuard),
  );
