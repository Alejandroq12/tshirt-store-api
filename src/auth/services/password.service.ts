import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';

import type { EnvironmentVariables } from '../../config/env.validation';
import { HashSlots } from './hash-slots';

@Injectable()
export class PasswordService {
  private readonly options: argon2.HashOptions;
  private readonly slots = new HashSlots();

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    this.options = {
      type: argon2.argon2id,
      memoryCost: config.get('PASSWORD_HASH_MEMORY_KIB', { infer: true }),
      timeCost: config.get('PASSWORD_HASH_TIME_COST', { infer: true }),
      parallelism: config.get('PASSWORD_HASH_PARALLELISM', { infer: true }),
    };
  }

  hash(plainText: string): Promise<string> {
    return this.slots.run(() => argon2.hash(plainText, this.options));
  }

  // The refusal of a full queue leaves outside the try: a request that never
  // had its turn is not a wrong password.
  verify(plainText: string, digest: string): Promise<boolean> {
    return this.slots.run(async () => {
      try {
        return await argon2.verify(digest, plainText);
      } catch {
        return false;
      }
    });
  }
}
