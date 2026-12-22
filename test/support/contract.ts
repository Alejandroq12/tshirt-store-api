import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

// Ajv resolves a $ref against the $id of the document that holds it and
// rejects one that is not a URL, so the contract gets an invented https one.
const CONTRACT_ID = 'https://contract.tshirt-store.test/openapi.json';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

interface Reference {
  $ref: string;
}

interface HeaderObject {
  required?: boolean;
  schema: Record<string, unknown>;
}

interface ResponseObject {
  headers?: Record<string, HeaderObject | Reference>;
  content?: Record<string, unknown>;
}

interface OperationObject {
  operationId: string;
  responses: Record<string, ResponseObject | Reference>;
}

interface OpenApiDocument {
  paths: Record<string, Partial<Record<string, OperationObject>>>;
}

export interface ContractHeader {
  name: string;
  required: boolean;
  numeric: boolean;
  validate: ValidateFunction;
}

/** What the contract declares for one operation and status code. */
export interface ResponseContract {
  /** Media type to body validator; empty when the response has no body. */
  content: Map<string, ValidateFunction>;
  headers: ContractHeader[];
}

export interface ContractOperation {
  operationId: string;
  method: string;
  pathTemplate: string;
  /** Status code to what the contract declares for it. */
  responses: Map<string, ResponseContract>;
}

interface Route {
  method: string;
  pattern: RegExp;
  parameters: number;
  operation: ContractOperation;
}

const document = parse(
  readFileSync(resolve(__dirname, '..', '..', 'api', 'openapi.yaml'), 'utf8'),
) as OpenApiDocument;

// OpenAPI 3.1 schemas are JSON Schema 2020-12. Strict mode is off because the
// contract carries OpenAPI keywords such as `example` that are not JSON
// Schema; `password` and `binary` only describe request fields.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addFormat('password', true);
ajv.addFormat('binary', true);
ajv.addSchema({ ...document, $id: CONTRACT_ID });

const escapeSegment = (segment: string): string =>
  encodeURIComponent(segment.replace(/~/g, '~0').replace(/\//g, '~1'));

const pointerOf = (segments: string[]): string =>
  `#/${segments.map(escapeSegment).join('/')}`;

const isReference = (value: object): value is Reference => '$ref' in value;

// Follows a local reference to the object it names and returns that object
// together with its JSON pointer, which the schema references below start from.
function follow<T extends object>(
  value: T | Reference,
  segments: string[],
): { value: T; segments: string[] } {
  if (!isReference(value)) {
    return { value, segments };
  }
  const target = value.$ref
    .replace(/^#\//, '')
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  const resolved = target.reduce<unknown>(
    (node, segment) => (node as Record<string, unknown>)[segment],
    document,
  ) as T | Reference;
  return follow(resolved, target);
}

const compileAt = (segments: string[]): ValidateFunction =>
  ajv.compile({ $ref: `${CONTRACT_ID}${pointerOf(segments)}` });

function compileResponse(
  declared: ResponseObject | Reference,
  segments: string[],
): ResponseContract {
  const response = follow(declared, segments);
  const content = new Map<string, ValidateFunction>();
  for (const mediaType of Object.keys(response.value.content ?? {})) {
    content.set(
      mediaType,
      compileAt([...response.segments, 'content', mediaType, 'schema']),
    );
  }
  const headers = Object.entries(response.value.headers ?? {}).map(
    ([name, header]) => {
      const resolved = follow(header, [...response.segments, 'headers', name]);
      const type = resolved.value.schema.type;
      return {
        name,
        required: resolved.value.required === true,
        numeric: type === 'integer' || type === 'number',
        validate: compileAt([...resolved.segments, 'schema']),
      };
    },
  );
  return { content, headers };
}

const routes: Route[] = Object.entries(document.paths).flatMap(
  ([pathTemplate, item]) =>
    METHODS.flatMap((method) => {
      const declared = item[method];
      if (!declared) {
        return [];
      }
      const responses = new Map<string, ResponseContract>();
      for (const [status, response] of Object.entries(declared.responses)) {
        responses.set(
          status,
          compileResponse(response, [
            'paths',
            pathTemplate,
            method,
            'responses',
            status,
          ]),
        );
      }
      const source = pathTemplate
        .split(/\{[^}]+\}/)
        .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]+');
      return [
        {
          method: method.toUpperCase(),
          pattern: new RegExp(`^${source}$`),
          parameters: (pathTemplate.match(/\{/g) ?? []).length,
          operation: {
            operationId: declared.operationId,
            method: method.toUpperCase(),
            pathTemplate,
            responses,
          },
        },
      ];
    }),
);

/**
 * The contract operation a request reaches, from its method and its path
 * without the `/v1` prefix and query string. A literal segment wins over a
 * path parameter, as it does in the router.
 */
export function findOperation(
  method: string,
  path: string,
): ContractOperation | undefined {
  return routes
    .filter(
      (route) =>
        route.method === method.toUpperCase() && route.pattern.test(path),
    )
    .sort((left, right) => left.parameters - right.parameters)[0]?.operation;
}
