import { withQueryTimeout } from './query-timeout';

const BASE = 'postgresql://user:pass@localhost:5432/store';

const optionsOf = (url: string) => new URL(url).searchParams.get('options');

describe('withQueryTimeout', () => {
  it('asks PostgreSQL to cancel a query after 10 s', () => {
    expect(withQueryTimeout(BASE)).toBe(
      `${BASE}?options=-c%20statement_timeout%3D10000`,
    );
  });

  it('keeps the parameters the URL already has', () => {
    const url = withQueryTimeout(`${BASE}?schema=public&sslmode=require`);

    expect(new URL(url).searchParams.get('schema')).toBe('public');
    expect(new URL(url).searchParams.get('sslmode')).toBe('require');
  });

  it('keeps the options the URL already has, after its own', () => {
    expect(
      optionsOf(withQueryTimeout(`${BASE}?options=-c%20lock_timeout%3D500`)),
    ).toBe('-c statement_timeout=10000 -c lock_timeout=500');
  });

  it('leaves a plus sign in the password as it is', () => {
    const url = withQueryTimeout('postgresql://user:a+b@localhost:5432/store');

    expect(url).toContain('user:a+b@');
    expect(url.split('?')[1]).not.toContain('+');
  });
});
