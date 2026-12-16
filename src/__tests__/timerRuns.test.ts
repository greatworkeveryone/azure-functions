/// <reference types="jest" />
// DL-12: a timer that fails must fail where someone sees it — a TimerRuns row,
// the error log, Sentry, and a failed invocation in Azure — never a quiet
// "complete".
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InvocationContext, Timer } from "@azure/functions";

jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createServiceRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
}));
jest.mock("../sentry", () => ({
  Sentry: { captureException: jest.fn(), flush: jest.fn().mockResolvedValue(true) },
}));

import { runTimer, TIMER_NAMES } from "../timerRuns";
import { IDLE } from "../timerIdle";

const db = jest.requireMock("../db") as Record<"closeConnection" | "createServiceRequestConnection" | "executeQuery", jest.Mock>;
const { Sentry } = jest.requireMock("../sentry") as { Sentry: { captureException: jest.Mock; flush: jest.Mock } };

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const timer = { isPastDue: false } as unknown as Timer;
const FUNCTIONS = join(__dirname, "..", "functions");

const writes = () =>
  db.executeQuery.mock.calls.map((c: unknown[]) => ({
    params: Object.fromEntries(((c[2] as { name: string; value: unknown }[]) ?? []).map((p) => [p.name, p.value])),
    sql: String(c[1]),
  }));

beforeEach(() => {
  jest.clearAllMocks();
  db.createServiceRequestConnection.mockResolvedValue({});
  db.executeQuery.mockResolvedValue([]);
});

describe("runTimer", () => {
  it("records Outcome 'error' with the message, tells Sentry, and rethrows, in one connection and one INSERT", async () => {
    const boom = new Error("Invalid object name 'dbo.GraphSubscriptions'.");
    const run = runTimer("renewGraphSubscription", async () => {
      throw boom;
    });

    await expect(run(timer, ctx)).rejects.toBe(boom);

    expect(db.createServiceRequestConnection).toHaveBeenCalledTimes(1);
    expect(writes()).toHaveLength(1);
    const [row] = writes();
    expect(row.sql).toMatch(/INSERT INTO dbo\.TimerRuns \(Name, StartedAt, FinishedAt, Outcome, Error, Counts\)/);
    expect(row.sql).not.toMatch(/UPDATE|running/);
    expect(row.params).toMatchObject({ Error: boom.message, Name: "renewGraphSubscription", Outcome: "error" });
    expect(ctx.error).toHaveBeenCalledWith(expect.stringContaining("renewGraphSubscription failed"));
    expect(Sentry.captureException).toHaveBeenCalledWith(boom, { tags: { timer: "renewGraphSubscription" } });
    expect(Sentry.flush).toHaveBeenCalled();
  });

  it("records Outcome 'ok' with the counts the body returns, in one connection and one INSERT", async () => {
    await runTimer("escalationSweepTimer", async () => ({ raised: 2, scanned: 2, skipped: 0 }))(timer, ctx);
    expect(db.createServiceRequestConnection).toHaveBeenCalledTimes(1);
    expect(writes()).toHaveLength(1);
    expect(writes()[0].params).toMatchObject({ Counts: '{"raised":2,"scanned":2,"skipped":0}', Error: null, Outcome: "ok" });
  });

  it("writes no row, and opens no connection, for a run that did nothing", async () => {
    await runTimer("commsSendTimer", async () => IDLE)(timer, ctx);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
  });

  it("still writes a row when a body that would have been idle throws", async () => {
    await expect(
      runTimer("commsSendTimer", async () => {
        throw new Error("boom");
      })(timer, ctx),
    ).rejects.toThrow("boom");
    expect(writes()).toHaveLength(1);
    expect(writes()[0].params).toMatchObject({ Outcome: "error" });
  });

  it("still runs the timer, and still fails it, when the run can't be recorded", async () => {
    db.createServiceRequestConnection.mockRejectedValue(new Error("Login failed"));
    const body = jest.fn().mockRejectedValue(new Error("myBuildings 500"));
    await expect(runTimer("syncAllWorkRequestsTimer", body)(timer, ctx)).rejects.toThrow("myBuildings 500");
    expect(body).toHaveBeenCalled();
    expect(ctx.warn).toHaveBeenCalledWith(expect.stringContaining("could not record"));
  });

  it("records a void run as ok with no counts", async () => {
    await runTimer("ledgerVerifyTimer", async () => undefined)(timer, ctx);
    expect(writes()[0].params).toMatchObject({ Counts: null, Name: "ledgerVerifyTimer", Outcome: "ok" });
  });
});

describe("every timer is wrapped", () => {
  const registrations = readdirSync(FUNCTIONS)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .flatMap((f) =>
      [...readFileSync(join(FUNCTIONS, f), "utf8").matchAll(/app\.timer\(\s*"([^"]+)"\s*,\s*\{([\s\S]*?)\n\}\);/g)].map((m) => ({
        block: m[2],
        file: f,
        name: m[1],
      })),
    );

  it("registers exactly the timers TIMER_NAMES lists", () => {
    expect(registrations.map((r) => r.name).sort()).toEqual([...TIMER_NAMES].sort());
  });

  it.each(registrations)("$name hands its handler to runTimer under its own name", ({ block, name }) => {
    expect(block).toMatch(new RegExp(`handler:\\s*runTimer\\(\\s*"${name}"`));
  });

  it("no longer ships sqlKeepWarmTimer (SQL is always on)", () => {
    expect(existsSync(join(FUNCTIONS, "sqlKeepWarmTimer.ts"))).toBe(false);
  });
});
