import { HttpException, HttpStatus } from '@nestjs/common';

// One Argon2id hash takes 19 MiB and one of the four threads Node shares with
// file and DNS work, so a burst of sign-ins could take them all.
const HASHES_AT_A_TIME = 2;

// Past this a request would wait seconds for its turn, so it is refused at once.
const LONGEST_QUEUE = 100;

export class HashSlots {
  private free = HASHES_AT_A_TIME;
  private readonly waiting: (() => void)[] = [];

  async run<T>(hash: () => Promise<T>): Promise<T> {
    await this.enter();

    try {
      return await hash();
    } finally {
      this.leave();
    }
  }

  private async enter(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return;
    }
    if (this.waiting.length >= LONGEST_QUEUE) {
      throw new HttpException(
        'Too many password requests are waiting. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  // The slot goes straight to the first in line. Freeing it as well would add
  // one slot for every hash that waited.
  private leave(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free += 1;
  }
}
