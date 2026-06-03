import { describe, expect, test } from "bun:test";

// Graceful shutdown (T71) is signal-driven, so it can only be exercised on a platform with real
// POSIX signals — Windows has no SIGTERM and `kill` there just TerminateProcess's the server
// without ever invoking the handler. Also needs a DB so the server boots past initDb(). Runs in
// CI (Linux) and skips locally on Windows.
const RUNNABLE = process.platform !== "win32" && !!process.env.DATABASE_URL;
const d = RUNNABLE ? describe : describe.skip;

d("server: graceful shutdown (T71)", () => {
  test("SIGTERM drains in-flight work and exits cleanly (code 0)", async () => {
    const port = 3517;
    const proc = Bun.spawn(["bun", "server.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: String(port) },
      stdout: "pipe",
      stderr: "pipe",
    });

    // Wait until the server is actually listening. `Connection: close` so no pooled keep-alive
    // socket from the probe lingers to block the graceful drain.
    const base = `http://localhost:${port}`;
    let up = false;
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`${base}/health`, { headers: { connection: "close" } });
        if (r.ok) { up = true; break; }
      } catch { /* not listening yet */ }
      await Bun.sleep(100);
    }
    expect(up).toBe(true);

    proc.kill("SIGTERM");
    const exitCode = await Promise.race([
      proc.exited,
      Bun.sleep(8000).then(() => "timeout" as const),
    ]);
    if (exitCode === "timeout") proc.kill("SIGKILL");

    expect(exitCode).toBe(0);
    const out = await new Response(proc.stdout).text();
    expect(out).toContain("draining in-flight");
  });
});
