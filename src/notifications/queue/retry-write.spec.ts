import { retryWrite } from './retry-write';

describe('retryWrite', () => {
  const write = jest.fn();

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('writes once when the first attempt succeeds', async () => {
    write.mockResolvedValue({ count: 1 });

    await retryWrite(write);

    expect(write).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops at the first attempt that succeeds', async () => {
    write
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ count: 1 });

    const written = retryWrite(write);
    await jest.advanceTimersByTimeAsync(60_000);

    await expect(written).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
  });

  // The waits are written out so that changing one fails here.
  it('waits 250, 1,000 and 3,000 ms, then rejects with the last error', async () => {
    const last = new Error('database unreachable');
    write
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockRejectedValueOnce(new Error('third'))
      .mockRejectedValueOnce(last);

    const rejected = expect(retryWrite(write)).rejects.toBe(last);
    for (const [attempts, delay] of [
      [1, 250],
      [2, 1_000],
      [3, 3_000],
    ]) {
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(write).toHaveBeenCalledTimes(attempts);
      await jest.advanceTimersByTimeAsync(1);
      expect(write).toHaveBeenCalledTimes(attempts + 1);
    }

    await rejected;
    expect(jest.getTimerCount()).toBe(0);
  });
});
