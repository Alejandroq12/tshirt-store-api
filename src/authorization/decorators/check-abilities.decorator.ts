import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';

import { AbilitiesGuard } from '../guards/abilities.guard';
import {
  REQUIRED_ABILITIES,
  type RequiredAbility,
} from '../required-abilities';

export const CheckAbilities = (
  ...abilities: RequiredAbility[]
): MethodDecorator & ClassDecorator =>
  applyDecorators(
    SetMetadata(REQUIRED_ABILITIES, abilities),
    UseGuards(AbilitiesGuard),
  );
