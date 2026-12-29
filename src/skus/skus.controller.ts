import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { OptionalAuth } from '../auth/decorators/optional-auth.decorator';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import { API_PREFIX } from '../bootstrap';
import { ValidationProblemException } from '../common/problems';
import {
  CreateSkuRequest,
  ListStockMovementsQuery,
  SkuIdParams,
  UpdateSkuRequest,
} from './skus.dto';
import { SkusService } from './services/skus.service';
import { StockMovementsService } from './services/stock-movements.service';
import type {
  SkuDetailResponse,
  SkuResponse,
  StockMovementPageResponse,
} from './types/skus.types';

@Controller('skus')
export class SkusController {
  constructor(
    private readonly skus: SkusService,
    private readonly movements: StockMovementsService,
  ) {}

  @Post()
  @CheckAbilities({ action: 'create', subject: 'ProductSku' })
  async createSku(
    @Body() input: CreateSkuRequest,
    @CurrentUser() user: SessionPrincipal,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SkuResponse> {
    const sku = await this.skus.create(input, user);
    response.location(`/${API_PREFIX}/skus/${sku.id}`);
    return sku;
  }

  @Get(':skuId')
  @OptionalAuth()
  getSku(
    @Param() { skuId }: SkuIdParams,
    @CurrentUser({ optional: true }) user?: SessionPrincipal,
  ): Promise<SkuDetailResponse> {
    return this.skus.get(skuId, user);
  }

  @Patch(':skuId')
  @CheckAbilities({ action: 'update', subject: 'ProductSku' })
  updateSku(
    @Param() { skuId }: SkuIdParams,
    @Body() input: UpdateSkuRequest,
    @CurrentUser() user: SessionPrincipal,
  ): Promise<SkuResponse> {
    if (
      input.expectedStockQuantity !== undefined &&
      input.stockQuantity === undefined
    ) {
      throw new ValidationProblemException([
        {
          field: 'expectedStockQuantity',
          message: 'expectedStockQuantity needs stockQuantity.',
        },
      ]);
    }
    if (
      input.skuCode === undefined &&
      input.size === undefined &&
      input.color === undefined &&
      input.price === undefined &&
      input.stockQuantity === undefined
    ) {
      throw new ValidationProblemException([
        { field: '', message: 'At least one property is required.' },
      ]);
    }

    return this.skus.update(skuId, input, user);
  }

  @Get(':skuId/stock-movements')
  @CheckAbilities({ action: 'read', subject: 'StockMovement' })
  listStockMovements(
    @Param() { skuId }: SkuIdParams,
    @Query() query: ListStockMovementsQuery,
  ): Promise<StockMovementPageResponse> {
    return this.movements.list(skuId, query);
  }
}
