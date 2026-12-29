import { Injectable, NotFoundException } from '@nestjs/common';
import type { StockMovement } from '@prisma/client';

import { pageSize } from '../../common/pagination/page-size';
import { PrismaService } from '../../prisma/prisma.service';
import { ListStockMovementsQuery } from '../skus.dto';
import type {
  StockMovementPageResponse,
  StockMovementResponse,
} from '../types/skus.types';

const stockMovementResponse = (
  movement: StockMovement,
): StockMovementResponse => ({
  id: movement.id,
  reason: movement.reason.toLowerCase() as StockMovementResponse['reason'],
  quantity: movement.quantity,
  stockAfter: movement.stockAfter,
  orderId: movement.orderId,
  changedBy: movement.changedBy,
  createdAt: movement.createdAt.toISOString(),
});

@Injectable()
export class StockMovementsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    skuId: string,
    { limit: requested, offset }: ListStockMovementsQuery,
  ): Promise<StockMovementPageResponse> {
    const limit = pageSize(requested);
    const where = { skuId };
    const [sku, movements, total] = await this.prisma.$transaction([
      this.prisma.productSku.findUnique({
        where: { id: skuId },
        select: { id: true },
      }),
      this.prisma.stockMovement.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
      }),
      this.prisma.stockMovement.count({ where }),
    ]);
    if (!sku) throw new NotFoundException();

    return {
      items: movements.map(stockMovementResponse),
      pagination: { limit, offset, total },
    };
  }
}
