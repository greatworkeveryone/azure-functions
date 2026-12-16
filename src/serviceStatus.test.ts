/// <reference types="jest" />
// The status answers from the same rules the enforcing code applies, so it can't say "on" while a gate is shut.
import type { Connection } from "tedious";

jest.mock("./db", () => ({ executeQuery: jest.fn().mockResolvedValue([{ LastSynced: new Date("2026-12-15T10:00:00Z") }]) }));
jest.mock("./myob-auth-store", () => ({ readMyobAuthRow: jest.fn() }));
jest.mock("./myob-company-files-store", () => ({ readFileMode: jest.fn() }));
jest.mock("./myob-controls-store", () => ({ readControls: jest.fn() }));
jest.mock("./plannerFlag", () => ({ plannerSyncEnabled: (env: NodeJS.ProcessEnv) => env.PLANNER_SYNC_ENABLED === "true" }));

import { readMyobStatus, readServiceStatus } from "./serviceStatus";

const auth = jest.requireMock("./myob-auth-store") as { readMyobAuthRow: jest.Mock };
const files = jest.requireMock("./myob-company-files-store") as { readFileMode: jest.Mock };
const controls = jest.requireMock("./myob-controls-store") as { readControls: jest.Mock };
const db = jest.requireMock("./db") as { executeQuery: jest.Mock };
const conn = {} as Connection;
const PROD = { AZURE_FUNCTIONS_ENVIRONMENT: "Production", MYOB_COMPANY_FILE_ID: "FILE-1" } as NodeJS.ProcessEnv;
const LINKED = { BusinessId: "FILE-1", TokenCiphertext: "x", TokenKeyVersion: 1 };
const row = (over: Record<string, unknown> = {}) => ({ dryRun: false, enabled: true, operation: "purchaseorders.create", pausedAll: false, ...over });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.MYOB_TOKEN_KEY = Buffer.alloc(32, 1).toString("base64");
  auth.readMyobAuthRow.mockResolvedValue(LINKED);
  files.readFileMode.mockResolvedValue("write");
  controls.readControls.mockResolvedValue([row()]);
});

describe("MYOB status", () => {
  it("writes are enabled only when the master switch, the file's mode and a live control all agree", async () => {
    expect(await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "true" })).toMatchObject({ myobConnected: true, myobPaused: false, myobWritesEnabled: true });
    expect((await readMyobStatus(conn, PROD)).myobWritesEnabled).toBe(false);
    expect((await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "TRUE" })).myobWritesEnabled).toBe(false);
    files.readFileMode.mockResolvedValue("read");
    expect((await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "true" })).myobWritesEnabled).toBe(false);
    files.readFileMode.mockResolvedValue("write");
    controls.readControls.mockResolvedValue([row({ dryRun: true })]);
    expect((await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "true" })).myobWritesEnabled).toBe(false);
    controls.readControls.mockResolvedValue([]);
    expect((await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "true" })).myobWritesEnabled).toBe(false);
  });

  it("a paused file is paused and never writes", async () => {
    controls.readControls.mockResolvedValue([row({ pausedAll: true })]);
    expect(await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "true" })).toMatchObject({ myobPaused: true, myobWritesEnabled: false });
  });

  it("staging is never connected, whatever else is set", async () => {
    expect(await readMyobStatus(conn, { AZURE_FUNCTIONS_ENVIRONMENT: "Staging", MYOB_COMPANY_FILE_ID: "FILE-1", MYOB_WRITES_ENABLED: "true" })).toEqual({
      myobConnected: false, myobPaused: false, myobWritesEnabled: false,
    });
  });

  it("not linked reads as not connected; an unreadable table reads as off", async () => {
    auth.readMyobAuthRow.mockResolvedValue(null);
    expect((await readMyobStatus(conn, PROD)).myobConnected).toBe(false);
    auth.readMyobAuthRow.mockRejectedValue(new Error("boom"));
    expect(await readMyobStatus(conn, { ...PROD, MYOB_WRITES_ENABLED: "true" })).toEqual({ myobConnected: false, myobPaused: false, myobWritesEnabled: false });
  });
});

describe("service status", () => {
  it("has exactly the agreed keys, and only booleans, one timestamp and the purpose keys", async () => {
    const status = await readServiceStatus(conn, { ...PROD, COMMS_SEND_ENABLED: "true", MYBUILDINGS_SYNC_ENABLED: "true", PLANNER_SYNC_ENABLED: "true" });
    expect(Object.keys(status).sort()).toEqual([
      "aiPurposesEnabled", "emailBroadcastEnabled", "emailSendingEnabled", "myBuildingsLastSyncedAt", "myBuildingsSyncEnabled",
      "myobConnected", "myobPaused", "myobWritesEnabled", "plannerEnabled",
    ]);
    expect(status).toMatchObject({
      aiPurposesEnabled: [], emailBroadcastEnabled: true, emailSendingEnabled: true, myBuildingsLastSyncedAt: "2026-12-15T10:00:00.000Z",
      myBuildingsSyncEnabled: true, plannerEnabled: true,
    });
    expect(JSON.stringify(status)).not.toMatch(/FILE-1|Bearer|key|secret/i);
  });

  it("each switch follows its own setting exactly", async () => {
    const off = await readServiceStatus(conn, PROD);
    expect(off).toMatchObject({ emailBroadcastEnabled: false, myBuildingsSyncEnabled: false, plannerEnabled: false });
    expect((await readServiceStatus(conn, { ...PROD, MYBUILDINGS_SYNC_ENABLED: "1" })).myBuildingsSyncEnabled).toBe(false);
    expect((await readServiceStatus(conn, { ...PROD, COMMS_SEND_ENABLED: "true", COMMS_SEND_DRY_RUN: "true" })).emailBroadcastEnabled).toBe(false);
  });

  it("staging sends no email and creates no Planner task", async () => {
    const staging = await readServiceStatus(conn, { AZURE_FUNCTIONS_ENVIRONMENT: "Staging", COMMS_SEND_ENABLED: "true", PLANNER_SYNC_ENABLED: "true" });
    expect(staging).toMatchObject({ emailBroadcastEnabled: false, emailSendingEnabled: false, plannerEnabled: false });
  });

  it("lists AI purposes only while the gateway is on and configured", async () => {
    const saved = { ...process.env };
    process.env.AI_ENABLED = "true";
    process.env.AI_PROVIDER = "mock";
    process.env.AI_PURPOSES_ENABLED = "nope,also_not";
    expect((await readServiceStatus(conn, PROD)).aiPurposesEnabled).toEqual([]);
    process.env = saved;
    delete process.env.AI_ENABLED;
    expect((await readServiceStatus(conn, PROD)).aiPurposesEnabled).toEqual([]);
  });

  it("an unreadable sync time is null, not an error", async () => {
    db.executeQuery.mockRejectedValueOnce(new Error("down"));
    expect((await readServiceStatus(conn, PROD)).myBuildingsLastSyncedAt).toBeNull();
  });
});
