const ignore = (): void => undefined;

/**
 * Wraps an async job so that its runs never overlap. A call made while a run is under way waits for that run, then gets
 * ONE fresh run shared with every other call made meanwhile. So a caller always gets the result of a run that started
 * after its call (never a stale one), and a burst of calls costs at most two runs.
 */
export function coalesce<T>(job: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  let queued: Promise<T> | undefined;
  const run = (): Promise<T> => {
    if (running) {
      queued ??= running.then(ignore, ignore).then(() => {
        queued = undefined;
        return run();
      });
      return queued;
    }
    const p: Promise<T> = job().finally(() => {
      if (running === p) running = undefined;
    });
    running = p;
    return p;
  };
  return run;
}
