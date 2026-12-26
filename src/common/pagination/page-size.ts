// The contract gives `limit` no maximum, so a larger one is shortened rather
// than refused, and no caller that sends one breaks: https://google.aip.dev/158
export const MAX_PAGE_SIZE = 100;

export const pageSize = (limit: number): number =>
  Math.min(limit, MAX_PAGE_SIZE);
