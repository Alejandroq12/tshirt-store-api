import {
  enforceShutdownDeadline,
  SHUTDOWN_DEADLINE_MS,
} from './shutdown-deadline';

describe('enforceShutdownDeadline', () => {
  let signalled: () => void;
  const exit = jest.fn();
  const write = jest.fn();

  beforeEach(() => {
    jest.useFakeTimers();
    exit.mockReset();
    write.mockReset();
    jest.spyOn(process, 'once').mockImplementation((event, listener) => {
      if (event === 'SIGTERM') signalled = listener as () => void;
      return process;
    });
    jest.spyOn(process, 'exit').mockImplementation(exit as never);
    jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((line: unknown, written?: unknown) => {
        write(line);
        (written as () => void)();
        return true;
      });
    enforceShutdownDeadline();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('ends before Heroku kills the process 30 s after SIGTERM', () => {
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThan(30_000);
  });

  it('says why and exits with 1 when the shutdown is still running', () => {
    signalled();

    jest.advanceTimersByTime(SHUTDOWN_DEADLINE_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);

    expect(write).toHaveBeenCalledTimes(1);
    const [line] = write.mock.calls[0] as [string];
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      level: 'fatal',
      msg: 'shutdown did not finish in time',
      deadlineMs: SHUTDOWN_DEADLINE_MS,
    });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('does not count time before the signal', () => {
    jest.advanceTimersByTime(SHUTDOWN_DEADLINE_MS * 2);

    expect(exit).not.toHaveBeenCalled();
  });

  it('does not keep a finished process alive', () => {
    const timers = jest.spyOn(global, 'setTimeout');

    signalled();

    const timer = timers.mock.results[0].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
  });
});
