import { HttpStatus, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ValidationError } from 'class-validator';
import type { Application, NextFunction, Request, Response } from 'express';
import type { Server } from 'node:http';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';

import { ProblemExceptionFilter } from './common/filters/problem-exception.filter';
import { SECRET_VARIABLES } from './logging/redaction';
import { createSecretScrubber } from './logging/secret-scrubber';
import {
  flattenValidationErrors,
  ValidationProblemException,
} from './common/problems';
import type { AppConfigService } from './config/config.module';

export const API_PREFIX = 'v1';

// Heroku's router keeps idle connections to the dyno open for 90 s. A server
// that closes them sooner (Node's default is 5 s) races the router reusing
// one and the request fails with a router 503 (H13/H18). Stay above 90 s, and
// keep headersTimeout above keepAliveTimeout as Node requires.
export const KEEP_ALIVE_TIMEOUT_MS = 95_000;
export const HEADERS_TIMEOUT_MS = 96_000;

const parseOrigins = (value: string): string[] =>
  value
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

export function configureApp(app: INestApplication): INestApplication {
  const config = app.get<AppConfigService>(ConfigService);

  app.useLogger(app.get(Logger));

  app.setGlobalPrefix(API_PREFIX);

  const server = app.getHttpServer() as Server;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;

  const expressApp = app.getHttpAdapter().getInstance() as Application;
  expressApp.set('trust proxy', config.get('TRUST_PROXY', { infer: true }));

  // On shutdown Node closes only the connections that are idle at that moment.
  // One that was still answering stayed open for the whole keep-alive time, and
  // Heroku kills the process after 30 s.
  expressApp.use(
    (_request: Request, response: Response, next: NextFunction) => {
      response.once('close', () => {
        if (!server.listening) server.closeIdleConnections();
      });
      next();
    },
  );

  expressApp.use(helmet());

  // Sign-in and refresh return tokens in the body, and carts and orders are
  // per user, so no shared or browser cache may keep a response.
  expressApp.use(
    (_request: Request, response: Response, next: NextFunction) => {
      response.setHeader('Cache-Control', 'no-store');
      next();
    },
  );

  app.enableCors({
    origin: parseOrigins(config.get('CORS_ALLOWED_ORIGINS', { infer: true })),
    credentials: true,
    exposedHeaders: ['X-Request-Id', 'Retry-After', 'Location'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: (errors: ValidationError[]) =>
        new ValidationProblemException(flattenValidationErrors(errors)),
    }),
  );

  const scrubSecrets = createSecretScrubber(
    SECRET_VARIABLES.map((name) => process.env[name]),
  );

  app.useGlobalFilters(new ProblemExceptionFilter(scrubSecrets));

  return app;
}
