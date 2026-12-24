import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

import { IS_PUBLIC } from '../auth/decorators/public.decorator';
import { HealthController } from './health.controller';
import type { HealthService } from './services/health.service';

describe('HealthController', () => {
  const check = jest.fn();
  const controller = new HealthController({
    check,
  } as unknown as HealthService);

  it('serves GET /health without a token', () => {
    const handler = Object.getOwnPropertyDescriptor(
      HealthController.prototype,
      'getHealth',
    )?.value as object;

    expect(Reflect.getMetadata(PATH_METADATA, HealthController)).toBe('health');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
    expect(Reflect.getMetadata(IS_PUBLIC, handler)).toBe(true);
  });

  it('returns what the service reports', async () => {
    check.mockResolvedValue({ status: 'ok' });

    await expect(controller.getHealth()).resolves.toEqual({ status: 'ok' });
  });
});
