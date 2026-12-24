import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';

import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './support/create-test-app';

describe('Health (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = (await createTestApp()) as INestApplication<App>;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const getHealth = () => request(app.getHttpServer()).get('/v1/health');

  it('answers 200 without a token while PostgreSQL answers', async () => {
    const response = await getHealth().expect(200);

    expect(response.body).toEqual({ status: 'ok' });
  });

  it('answers 503 without the reason while PostgreSQL does not', async () => {
    jest
      .spyOn(app.get(PrismaService), '$queryRaw')
      .mockRejectedValue(new Error("Can't reach db.internal:5432"));

    const response = await getHealth().expect(503);

    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(response.body).toEqual({
      type: 'about:blank',
      title: 'Service Unavailable',
      status: 503,
      instance: '/v1/health',
    });
  });
});
