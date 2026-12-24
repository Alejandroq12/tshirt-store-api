import { Controller, Get } from '@nestjs/common';

import { Public } from '../auth/decorators/public.decorator';
import { HealthService } from './services/health.service';
import type { HealthResponse } from './types/health.types';

@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @Public()
  getHealth(): Promise<HealthResponse> {
    return this.health.check();
  }
}
