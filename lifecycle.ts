// lifecycle.ts — graceful shutdown (T71), decoupled from the server module so it's unit-testable
// (the signal-driven path otherwise only runs in the Linux spawn test). On SIGTERM/SIGINT: stop
// accepting connections and drain in-flight requests, then close the DB pool, then exit. A
// force-timeout backstops a stalled drain (idle keep-alive, a hung request, a slow pool close) so
// exit can never hang; a second signal forces an immediate exit for impatient dev Ctrl-C.
import { log } from "./log";

export interface ShutdownDeps {
  stop: () => Promise<void> | void;     // stop the server (drain in-flight)
  closeDb: () => Promise<void> | void;  // close the DB pool
  exit: (code: number) => void;         // injected so tests don't kill the runner
  graceMs?: number;                     // force-exit deadline (default 10s)
}

let shuttingDown = false;

export async function shutdown(signal: string, deps: ShutdownDeps): Promise<void> {
  if (shuttingDown) {
    log.warn("shutdown.force", { reason: "second signal — forcing immediate exit" });
    deps.exit(1);
    return;
  }
  shuttingDown = true;
  log.info("shutdown: draining in-flight requests (signal again to force)", { signal });
  const force = setTimeout(() => {
    log.warn("shutdown.force", { reason: "grace elapsed — forcing exit" });
    deps.exit(1);
  }, deps.graceMs ?? 10_000);
  force.unref?.();
  try {
    await deps.stop();
    await deps.closeDb();
  } catch (err) {
    log.error("shutdown.error", { err: err instanceof Error ? err.message : String(err) });
  } finally {
    clearTimeout(force);
    deps.exit(0);
  }
}

// Reset the one-shot guard (tests only).
export function resetShutdownForTests(): void {
  shuttingDown = false;
}

// Wire SIGTERM/SIGINT to shutdown(). `proc`/`exit` are injectable so a test can emit a signal
// against a fake emitter without the real process exiting.
export function installSignalHandlers(
  server: { stop: () => Promise<void> | void },
  sql: { end?: () => Promise<void> } | null,
  opts: { proc?: NodeJS.EventEmitter; exit?: (code: number) => void } = {},
): void {
  const proc = opts.proc ?? process;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const deps: ShutdownDeps = {
    stop: () => server.stop(),
    closeDb: () => sql?.end?.(),
    exit,
  };
  proc.on("SIGTERM", () => void shutdown("SIGTERM", deps));
  proc.on("SIGINT", () => void shutdown("SIGINT", deps));
}
