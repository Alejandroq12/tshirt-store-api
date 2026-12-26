import { MAX_PAGE_SIZE, pageSize } from './page-size';

describe('pageSize', () => {
  it.each([
    [1, 1],
    [MAX_PAGE_SIZE, MAX_PAGE_SIZE],
    [MAX_PAGE_SIZE + 1, MAX_PAGE_SIZE],
    [Number.MAX_SAFE_INTEGER, MAX_PAGE_SIZE],
  ])('turns a limit of %d into a page of %d', (limit, size) => {
    expect(pageSize(limit)).toBe(size);
  });

  it('holds at most 100 records', () => {
    expect(MAX_PAGE_SIZE).toBe(100);
  });
});
