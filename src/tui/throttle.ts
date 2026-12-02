/**
 * Runs `fn` at once, then at most once more per `intervalMs`: calls inside the window
 * collapse into a single trailing run at its end.
 */
export function createTrailingThrottle(
  fn: () => void,
  intervalMs: number,
): (() => void) & { cancel(): void } {
  let lastRunAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    timer = null;
    lastRunAt = Date.now();
    fn();
  };

  const throttled = () => {
    if (timer) return;
    const wait = lastRunAt + intervalMs - Date.now();
    if (wait <= 0) {
      run();
      return;
    }
    timer = setTimeout(run, wait);
  };

  return Object.assign(throttled, {
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  });
}
