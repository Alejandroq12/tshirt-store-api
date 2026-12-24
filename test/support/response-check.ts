import type { ErrorObject } from 'ajv/dist/2020';
import type { NextFunction, Request, Response } from 'express';

import { API_PREFIX } from '../../src/bootstrap';
import { findOperation } from './contract';

export interface ObservedResponse {
  method: string;
  /** Path as requested, with the `/v1` prefix and any query string. */
  url: string;
  status: number;
  header: (name: string) => string | undefined;
  body: Buffer;
}

const PREFIX = `/${API_PREFIX}`;

// The probe routes exist only in the test harness and the contract does not
// know them.
const isProbe = (path: string): boolean =>
  path === '/probe' || path.startsWith('/probe/');

const describeError = (error: ErrorObject): string => {
  const params = error.params as Record<string, unknown>;
  const field = params.additionalProperty ?? params.unevaluatedProperty;
  const where = error.instancePath === '' ? 'body' : error.instancePath;
  return `${where} ${error.message ?? error.keyword}${
    typeof field === 'string' ? ` '${field}'` : ''
  }`;
};

const isJson = (mediaType: string): boolean =>
  mediaType === 'application/json' || mediaType.endsWith('+json');

/**
 * Compares one response with what the contract declares for its operation
 * and status code and returns one line per difference. A request that reaches
 * no contract operation, such as an unknown route or a probe, has nothing to
 * compare with and returns none.
 */
export function checkResponse(
  observed: ObservedResponse,
  options: { allowServerError: boolean } = { allowServerError: false },
): string[] {
  const [path] = observed.url.split('?');
  if (!path.startsWith(`${PREFIX}/`)) {
    return [];
  }
  const route = path.slice(PREFIX.length);
  if (isProbe(route)) {
    return [];
  }
  const operation = findOperation(observed.method, route);
  if (!operation) {
    return [];
  }
  const status = String(observed.status);
  if (observed.status === 500 && options.allowServerError) {
    return [];
  }
  const label = `${operation.operationId} ${status}`;
  const declared = operation.responses.get(status);
  if (!declared) {
    return [`${label}: status code not declared`];
  }

  const violations: string[] = [];

  for (const header of declared.headers) {
    const raw = observed.header(header.name);
    if (raw === undefined) {
      if (header.required) {
        violations.push(`${label}: header ${header.name} is missing`);
      }
      continue;
    }
    const value =
      header.numeric && /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
    if (!header.validate(value)) {
      for (const error of header.validate.errors ?? []) {
        violations.push(
          `${label}: header ${header.name} ${error.message ?? error.keyword}`,
        );
      }
    }
  }

  if (declared.content.size === 0) {
    if (observed.body.length > 0) {
      violations.push(`${label}: body sent where none is declared`);
    }
    return violations;
  }

  const mediaType = (observed.header('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const validate = declared.content.get(mediaType);
  if (!validate) {
    violations.push(
      `${label}: Content-Type '${mediaType}' is not one of ${[
        ...declared.content.keys(),
      ].join(', ')}`,
    );
    return violations;
  }

  let body: unknown = observed.body.toString('utf8');
  if (isJson(mediaType)) {
    try {
      body = JSON.parse(body as string);
    } catch {
      violations.push(`${label}: body is not valid JSON`);
      return violations;
    }
  }
  if (!validate(body)) {
    for (const error of validate.errors ?? []) {
      violations.push(`${label}: ${describeError(error)}`);
    }
  }
  return violations;
}

let violations: string[] = [];
let serverErrorAllowed = false;

/**
 * Lets the current test receive a 500 the contract does not declare. For a
 * test that provokes a server error on purpose.
 */
export function allowServerError(): void {
  serverErrorAllowed = true;
}

/** Returns the violations recorded so far and starts the next test clean. */
export function takeContractViolations(): string[] {
  const taken = violations;
  violations = [];
  serverErrorAllowed = false;
  return taken;
}

const toBuffer = (chunk: unknown, encoding: unknown): Buffer | undefined => {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk);
  }
  if (typeof chunk === 'string') {
    return Buffer.from(
      chunk,
      typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8',
    );
  }
  return undefined;
};

/**
 * Express middleware that keeps a copy of every response body and, once the
 * response ends, records how it differs from the contract. The test harness
 * installs it ahead of every other middleware so errors raised by the body
 * parser are seen too.
 */
export function recordContractViolations(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const chunks: Buffer[] = [];
  const collect = (args: unknown[]): void => {
    const chunk = toBuffer(args[0], args[1]);
    if (chunk) {
      chunks.push(chunk);
    }
  };

  const write = response.write.bind(response);
  response.write = function (this: Response, ...args: unknown[]) {
    collect(args);
    return Reflect.apply(write, this, args) as boolean;
  } as Response['write'];

  const end = response.end.bind(response);
  response.end = function (this: Response, ...args: unknown[]) {
    if (typeof args[0] !== 'function') {
      collect(args);
    }
    const result = Reflect.apply(end, this, args) as Response;
    try {
      violations.push(
        ...checkResponse(
          {
            method: request.method,
            url: request.originalUrl,
            status: response.statusCode,
            header: (name) => {
              const value = response.getHeader(name);
              if (value === undefined) {
                return undefined;
              }
              return Array.isArray(value) ? value.join(', ') : String(value);
            },
            body: Buffer.concat(chunks),
          },
          { allowServerError: serverErrorAllowed },
        ),
      );
    } catch (error) {
      violations.push(
        `${request.method} ${request.originalUrl}: the contract check failed: ${String(error)}`,
      );
    }
    return result;
  } as Response['end'];

  next();
}
