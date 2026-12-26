import { INestApplication } from '@nestjs/common';
import { Agent, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ProductsService } from '../src/products/services/products.service';
import type { ProductPageResponse } from '../src/products/types/products.types';
import { createTestApp } from './support/create-test-app';

const EMPTY_PAGE: ProductPageResponse = {
  items: [],
  pagination: { limit: 10, offset: 0, total: 0 },
};

describe('a request in flight during a shutdown (e2e)', () => {
  let app: INestApplication;
  // Keeps its connection open after the response, as Heroku's router does.
  const agent = new Agent({ keepAlive: true });

  beforeAll(async () => {
    app = await createTestApp();
    await app.listen(0);
  });

  afterAll(() => agent.destroy());

  it('is answered, and its connection does not hold the process open', async () => {
    const server = app.getHttpServer() as Server;
    let answer = (_page: ProductPageResponse): void => undefined;
    const started = new Promise<void>((resolve) => {
      jest.spyOn(app.get(ProductsService), 'list').mockImplementation(() => {
        resolve();
        return new Promise((respond) => {
          answer = respond;
        });
      });
    });
    const { port } = server.address() as AddressInfo;
    const status = new Promise<number | undefined>((resolve, reject) => {
      get(
        {
          agent,
          host: 'localhost',
          port,
          path: '/v1/products?limit=10&offset=0',
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        },
      ).on('error', reject);
    });
    await started;

    const closed = app.close().then(() => 'closed');
    while (server.listening) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    answer(EMPTY_PAGE);

    await expect(status).resolves.toBe(200);
    let timer: NodeJS.Timeout | undefined;
    const tooLate = new Promise((resolve) => {
      timer = setTimeout(() => resolve('still open after 5 s'), 5_000);
    });
    await expect(Promise.race([closed, tooLate])).resolves.toBe('closed');
    clearTimeout(timer);
  });
});
