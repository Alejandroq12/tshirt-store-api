import { checkResponse, type ObservedResponse } from './support/response-check';

const product = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  categoryId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  name: 'Essential Pocket T-Shirt',
  description: null,
  status: 'inactive',
  retiredAt: null,
  createdAt: '2026-08-26T14:00:00.000Z',
  updatedAt: '2026-08-26T14:00:00.000Z',
};

const observe = (
  overrides: Partial<Omit<ObservedResponse, 'header'>> & {
    headers?: Record<string, string>;
    json?: unknown;
  },
): ObservedResponse => {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    location: `/v1/products/${product.id}`,
    ...overrides.headers,
  };
  return {
    method: overrides.method ?? 'POST',
    url: overrides.url ?? '/v1/products',
    status: overrides.status ?? 201,
    header: (name) => headers[name.toLowerCase()],
    body:
      overrides.body ??
      Buffer.from(JSON.stringify(overrides.json ?? product), 'utf8'),
  };
};

const unauthorized = {
  type: 'about:blank',
  title: 'Unauthorized',
  status: 401,
};

describe('Response check against api/openapi.yaml (e2e)', () => {
  it('accepts a response that matches its operation', () => {
    expect(checkResponse(observe({}))).toEqual([]);
  });

  it('names the operation, the status code and the field of a renamed field', () => {
    const { name, ...rest } = product;

    expect(checkResponse(observe({ json: { ...rest, title: name } }))).toEqual(
      expect.arrayContaining([
        "createProduct 201: body must have required property 'name'",
        "createProduct 201: body must NOT have unevaluated properties 'title'",
      ]),
    );
  });

  it('names the path of a nested field with the wrong type', () => {
    expect(
      checkResponse(observe({ json: { ...product, status: 'archived' } })),
    ).toEqual([
      'createProduct 201: /status must be equal to one of the allowed values',
    ]);
  });

  it('refuses a status code the operation does not declare', () => {
    expect(
      checkResponse(
        observe({
          method: 'PATCH',
          url: `/v1/products/${product.id}/like`,
          status: 409,
        }),
      ),
    ).toEqual(['setProductLiked 409: status code not declared']);
  });

  it('refuses a Content-Type the status code does not declare', () => {
    expect(
      checkResponse(
        observe({
          status: 401,
          json: unauthorized,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ).toEqual([
      "createProduct 401: Content-Type 'application/json' is not one of application/problem+json",
    ]);
  });

  it('checks a declared header', () => {
    expect(
      checkResponse(observe({ headers: { location: 'not a uri reference' } })),
    ).toEqual([
      'createProduct 201: header Location must match format "uri-reference"',
    ]);
  });

  it('refuses a body where the contract declares none', () => {
    expect(
      checkResponse(
        observe({
          method: 'DELETE',
          url: '/v1/me/cart/items/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
          status: 204,
          json: {},
        }),
      ),
    ).toEqual(['removeCartItem 204: body sent where none is declared']);
  });

  it('ignores the probe routes of the test harness', () => {
    expect(
      checkResponse(observe({ url: '/v1/probe/guarded', method: 'GET' })),
    ).toEqual([]);
  });

  it('refuses a 500 unless the test provoked it on purpose', () => {
    const serverError = observe({
      status: 500,
      json: {
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
      },
      headers: { 'content-type': 'application/problem+json' },
    });

    expect(checkResponse(serverError)).toEqual([
      'createProduct 500: status code not declared',
    ]);
    expect(checkResponse(serverError, { allowServerError: true })).toEqual([]);
  });
});
