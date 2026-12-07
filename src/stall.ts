/** How often the watchdog timer asks to run, and the lateness reported as a stall. */
export const STALL_INTERVAL_MS = 100;
export const STALL_THRESHOLD_MS = 250;

/**
 * Detects event-loop stalls: stretches where Pi's main thread ran synchronous work (a render,
 * a large session write, an extension handler) and could not run timers or read sockets.
 *
 * A timer asks to run every STALL_INTERVAL_MS. When it runs at least STALL_THRESHOLD_MS late,
 * the loop was blocked for that long; `onStall` gets the blocked stretch in epoch milliseconds.
 * A stall that began partway through an interval is under-measured by up to STALL_INTERVAL_MS.
 */
export function watchStalls(onStall: (startMs: number, durationMs: number) => void): () => void {
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const late = now - last - STALL_INTERVAL_MS;
    last = now;
    if (late >= STALL_THRESHOLD_MS) onStall(performance.timeOrigin + now - late, late);
  }, STALL_INTERVAL_MS);
  // The watchdog never keeps Pi alive on its own.
  timer.unref();
  return () => clearInterval(timer);
}
