import { HashSlots } from './hash-slots';

// A hash that ends when the test says so.
const controlledHash = () => {
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => (finish = resolve));
  const hash = jest.fn(() => ended);
  return { hash, finish };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

const running = (hashes: { hash: jest.Mock }[]) =>
  hashes.map(({ hash }) => hash.mock.calls.length);

describe('HashSlots', () => {
  it('runs two hashes and starts the others in order', async () => {
    const slots = new HashSlots();
    const hashes = Array.from({ length: 4 }, controlledHash);
    const results = hashes.map(({ hash }) => slots.run(hash));
    await settle();
    expect(running(hashes)).toEqual([1, 1, 0, 0]);

    hashes[1].finish();
    await settle();
    expect(running(hashes)).toEqual([1, 1, 1, 0]);

    hashes[0].finish();
    await settle();
    expect(running(hashes)).toEqual([1, 1, 1, 1]);

    hashes.forEach(({ finish }) => finish());
    await Promise.all(results);
  });

  it('still has two slots after a queue', async () => {
    const slots = new HashSlots();
    await Promise.all(
      Array.from({ length: 6 }, () => slots.run(() => Promise.resolve())),
    );

    const hashes = Array.from({ length: 4 }, controlledHash);
    const results = hashes.map(({ hash }) => slots.run(hash));
    await settle();
    expect(running(hashes)).toEqual([1, 1, 0, 0]);

    hashes.forEach(({ finish }) => finish());
    await Promise.all(results);
  });

  it('gives back the slot of a hash that fails, and its result otherwise', async () => {
    const slots = new HashSlots();
    const failure = new Error('out of memory');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(slots.run(() => Promise.reject(failure))).rejects.toBe(
        failure,
      );
    }
    await expect(slots.run(() => Promise.resolve('digest'))).resolves.toBe(
      'digest',
    );
  });

  it('refuses a hash when a hundred wait, and serves those that wait', async () => {
    const slots = new HashSlots();
    const hashes = Array.from({ length: 102 }, controlledHash);
    const results = hashes.map(({ hash }) => slots.run(hash));
    const late = jest.fn(() => Promise.resolve());

    await expect(slots.run(late)).rejects.toMatchObject({
      status: 429,
      message: 'Too many password requests are waiting. Try again later.',
    });
    expect(late).not.toHaveBeenCalled();

    hashes.forEach(({ finish }) => finish());
    await Promise.all(results);
    expect(running(hashes)).toEqual(hashes.map(() => 1));
    await slots.run(late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});
