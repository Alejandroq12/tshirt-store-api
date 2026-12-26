// Heroku sends SIGKILL 30 s after SIGTERM and says nothing about what was still
// open. Ending first leaves one line that explains why the process stopped.
// https://devcenter.heroku.com/articles/dyno-shutdown-behavior
export const SHUTDOWN_DEADLINE_MS = 25_000;

const reportAndExit = (): void => {
  process.stderr.write(
    `${JSON.stringify({
      level: 'fatal',
      msg: 'shutdown did not finish in time',
      deadlineMs: SHUTDOWN_DEADLINE_MS,
    })}\n`,
    () => process.exit(1),
  );
};

// Once, not on: Nest ends a clean shutdown by sending itself the signal again,
// which kills the process only while nothing else listens for it. The timer is
// unreferenced so that waiting for it never keeps the process alive.
export const enforceShutdownDeadline = (): void => {
  process.once('SIGTERM', () => {
    setTimeout(reportAndExit, SHUTDOWN_DEADLINE_MS).unref();
  });
};
