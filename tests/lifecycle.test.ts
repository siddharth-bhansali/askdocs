import { describe, expect, test, beforeEach } from "bun:test";
import { EventEmitter } from "node:events";
import { shutdown, installSignalHandlers, resetShutdownForTests } from "../lifecycle";

describe("lifecycle: graceful shutdown (T71)", () => {
  beforeEach(() => resetShutdownForTests());

  test("drains the server, closes the DB, then exits 0", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    await shutdown("SIGTERM", {
      stop: () => { calls.push("stop"); },
      closeDb: () => { calls.push("closeDb"); },
      exit: (c) => exits.push(c),
    });
    expect(calls).toEqual(["stop", "closeDb"]);
    expect(exits).toEqual([0]);
  });

  test("a second signal forces an immediate exit(1)", async () => {
    const exits: number[] = [];
    const deps = { stop: () => {}, closeDb: () => {}, exit: (c: number) => exits.push(c) };
    await shutdown("SIGINT", deps); // first: graceful -> 0
    await shutdown("SIGINT", deps); // second: forced -> 1
    expect(exits).toEqual([0, 1]);
  });

  test("still exits 0 if draining throws", async () => {
    const exits: number[] = [];
    let closed = false;
    await shutdown("SIGTERM", {
      stop: () => { throw new Error("drain boom"); },
      closeDb: () => { closed = true; },
      exit: (c) => exits.push(c),
    });
    expect(closed).toBe(false); // stop threw before closeDb
    expect(exits).toEqual([0]); // error is logged, but exit still happens cleanly
  });

  test("force-timeout exits 1 when the drain stalls", async () => {
    const exits: number[] = [];
    void shutdown("SIGTERM", {
      stop: () => new Promise<void>(() => {}), // never resolves
      closeDb: () => {},
      exit: (c) => exits.push(c),
      graceMs: 5,
    });
    await Bun.sleep(40);
    expect(exits).toContain(1);
  });

  test("installSignalHandlers wires SIGTERM to a graceful shutdown", async () => {
    const proc = new EventEmitter();
    const exits: number[] = [];
    let stopped = false, dbClosed = false;
    installSignalHandlers(
      { stop: () => { stopped = true; } },
      { end: async () => { dbClosed = true; } },
      { proc, exit: (c) => exits.push(c) },
    );
    proc.emit("SIGTERM");
    await Bun.sleep(10);
    expect(stopped).toBe(true);
    expect(dbClosed).toBe(true);
    expect(exits).toEqual([0]);
  });
});
