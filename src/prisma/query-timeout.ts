// Heroku's router answers 503 after 30 s, but PostgreSQL keeps waiting: a
// query held by a lock kept its connection out of the pool until the lock was
// released. PostgreSQL cancels it first and the connection is free again.
export const STATEMENT_TIMEOUT_MS = 10_000;

// PostgreSQL reads `-c name=value` settings from the `options` parameter:
// https://docs.prisma.io/docs/v6/orm/overview/databases/postgresql
// Ours goes first because the last one wins, so a URL that already sets
// statement_timeout keeps its own.
export const withQueryTimeout = (databaseUrl: string): string => {
  const url = new URL(databaseUrl);
  const timeout = `-c statement_timeout=${STATEMENT_TIMEOUT_MS}`;
  const existing = url.searchParams.get('options');
  url.searchParams.set(
    'options',
    existing ? `${timeout} ${existing}` : timeout,
  );

  // searchParams writes a space as "+", which PostgreSQL would read as a plus
  // sign. Only the query is rewritten: a "+" in the password is a real one.
  url.search = url.search.replaceAll('+', '%20');
  return url.toString();
};
