import { ENQUEUE_TIMEOUT_MS, withEnqueueTimeout } from './enqueue-timeout';

describe('withEnqueueTimeout', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('settles with the enqueue when it finishes in time', async () => {
    await expect(withEnqueueTimeout(Promise.resolve('job'))).resolves.toBe(
      'job',
    );
    await expect(
      withEnqueueTimeout(Promise.reject(new Error('redis refused'))),
    ).rejects.toThrow('redis refused');
  });

  it('rejects an enqueue that is still waiting after the limit', async () => {
    jest.useFakeTimers();
    const pending = withEnqueueTimeout(new Promise<never>(() => undefined));

    jest.advanceTimersByTime(ENQUEUE_TIMEOUT_MS - 1);
    const settled = jest.fn();
    void pending.then(settled, settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    await expect(pending).rejects.toThrow('enqueue timed out');
  });

  it('clears its timer once the enqueue settles', async () => {
    jest.useFakeTimers();

    await withEnqueueTimeout(Promise.resolve(undefined));

    expect(jest.getTimerCount()).toBe(0);
  });
});
