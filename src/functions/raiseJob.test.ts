/// <reference types="jest" />
// U3: anyone raises a job with the short form; the raiser reads back only their own jobs, with no money.
import type { HttpRequest, InvocationContext } from "@azure/functions";

export {};

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), timer: jest.fn() } }));
jest.mock("../db", () => ({
  beginTransaction: jest.fn(),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn(),
  createRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn(),
}));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn(),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
  verifiedIdentityFromRequest: jest.fn(),
}));
jest.mock("../blob-storage", () => ({ generateReadSasUrl: jest.fn((name: string) => `https://blob/${name}?sas`) }));
jest.mock("../money-record-files", () => ({ moneyLinksOfJob: jest.fn() }));

import { getMyJob, getMyJobs, raiseJob } from "./raiseJob";
import { callsMatching, get, paramsOf, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { beginTransaction: jest.Mock; commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const money = require("../money-record-files") as { moneyLinksOfJob: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const send = (body: unknown) => raiseJob(post(body), ctx) as Promise<{ jsonBody: any; status: number }>;

const INSERT_JOB = /INSERT INTO dbo\.Jobs/;
const INSERT_EVENT = /INSERT INTO dbo\.JobEvents/;
const fran = { BuildingJobs: 4, DisplayName: "Fran Officer", OpenJobs: 3, Role: "facilities", UserID: 12 };

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "una@example.com", name: "Una User", oid: "oid-una" });
  db.beginTransaction.mockResolvedValue(undefined);
  db.commitTransaction.mockResolvedValue(undefined);
  db.rollbackTransaction.mockResolvedValue(undefined);
  db.createRequestConnection.mockResolvedValue({ id: "connection" });
  money.moneyLinksOfJob.mockResolvedValue(new Map());
  routeQueries(db.executeQuery, [
    { match: /FROM dbo\.Buildings WHERE BuildingID/, rows: [{ BuildingID: 3 }] },
    { match: /FROM dbo\.AppUsers u/, rows: [fran] },
    { match: INSERT_JOB, rows: [{ JobID: 41 }] },
  ]);
});

describe("raiseJob", () => {
  it("creates a New facilities job for the person who knows the building, marked as raised by staff", async () => {
    const res = await send({ buildingId: 3, description: "Water on the floor", title: "Leak in the lobby" });
    expect(res.status).toBe(200);
    const insert = paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0]);
    expect(insert).toMatchObject({ AssignedTo: "Fran Officer", AssignedToUserID: 12, BuildingID: 3, CreatedBy: "Una User", CreatedById: "oid-una", Title: "Leak in the lobby" });
    expect(callsMatching(db.executeQuery, INSERT_JOB)[0][1]).toMatch(/N'New', N'facilities', N'facilities'/);
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_EVENT)[0])).toMatchObject({ EventType: "raised_by_staff", JobID: 41 });
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("takes the raiser, status and owner from the server, never the body", async () => {
    await send({ AssignedToUserID: 99, CreatedById: "forged", IsContract: true, Status: "Done", buildingId: 3, createdBy: "Boss", title: "x" });
    const insert = paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0]);
    expect(insert.CreatedById).toBe("oid-una");
    expect(insert.AssignedToUserID).toBe(12);
    expect(Object.keys(insert).sort()).toEqual(["AssignedTo", "AssignedToUserID", "BuildingID", "CreatedBy", "CreatedById", "Description", "Title"]);
  });

  it("saves whatever resolveDefaultAssignee gives for facilities jobs (JA)", async () => {
    const defaults = require("../jobDefaultAssignee") as { resolveDefaultAssigneeCovered: (...a: unknown[]) => Promise<unknown> };
    const spy = jest.spyOn(defaults, "resolveDefaultAssigneeCovered").mockResolvedValue({ name: "Zed Named", source: "named", userId: 77 });
    await send({ buildingId: 3, title: "Broken door" });
    expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ buildingId: 3, kind: "facilities" }));
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedTo: "Zed Named", AssignedToUserID: 77 });
    spy.mockRestore();
  });

  it("leaves the job unassigned (a facilities team item) when nobody can take it", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.Buildings WHERE BuildingID/, rows: [{ BuildingID: 3 }] }, { match: INSERT_JOB, rows: [{ JobID: 42 }] }]);
    expect((await send({ buildingId: 3, title: "Broken door" })).status).toBe(200);
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0]).AssignedToUserID).toBeNull();
    const types = callsMatching(db.executeQuery, INSERT_EVENT).map((call) => paramsOf(call));
    expect(types).toEqual(expect.arrayContaining([expect.objectContaining({ EventType: "no_default_assignee", Text: "No default assignee is set for facilities jobs" })]));
  });

  it("refuses a missing title or building and an unknown building, writing nothing", async () => {
    expect((await send({ buildingId: 3, title: "  " })).status).toBe(400);
    expect((await send({ title: "x" })).status).toBe(400);
    routeQueries(db.executeQuery, []);
    expect((await send({ buildingId: 999, title: "x" })).status).toBe(404);
    expect(callsMatching(db.executeQuery, INSERT_JOB)).toHaveLength(0);
  });

  it("rolls back when the history entry fails", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.Buildings WHERE BuildingID/, rows: [{ BuildingID: 3 }] }, { match: INSERT_JOB, rows: [{ JobID: 43 }] }, { match: INSERT_EVENT, throws: new Error("boom") }]);
    expect((await send({ buildingId: 3, title: "x" })).status).toBe(500);
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  describe("the daily cap", () => {
    const withCount = (Raised: number) =>
      routeQueries(db.executeQuery, [
        { match: /COUNT\(\*\) AS Raised/, rows: [{ Raised }] },
        { match: /FROM dbo\.Buildings WHERE BuildingID/, rows: [{ BuildingID: 3 }] },
        { match: /FROM dbo\.AppUsers u/, rows: [fran] },
        { match: INSERT_JOB, rows: [{ JobID: 44 }] },
      ]);

    it("counts the caller's own raised jobs in the last 24 hours by the verified oid, with a bound parameter", async () => {
      withCount(3);
      expect((await send({ Oid: "forged", buildingId: 3, title: "x" })).status).toBe(200);
      const call = callsMatching(db.executeQuery, /COUNT\(\*\) AS Raised/)[0];
      expect(call[1]).toMatch(/c\.CreatedById = @Oid/);
      expect(call[1]).toMatch(/DATEADD\(HOUR, -24, SYSUTCDATETIME\(\)\)/);
      expect(paramsOf(call)).toEqual({ Oid: "oid-una" });
    });

    it("lets the 30th job through and refuses the 31st with a 429 and a plain sentence, writing nothing", async () => {
      withCount(29);
      expect((await send({ buildingId: 3, title: "x" })).status).toBe(200);
      jest.clearAllMocks();
      auth.requireRole.mockResolvedValue(null);
      auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "una@example.com", name: "Una User", oid: "oid-una" });
      db.createRequestConnection.mockResolvedValue({ id: "connection" });
      withCount(30);
      const res = await send({ buildingId: 3, title: "x" });
      expect(res.status).toBe(429);
      expect(res.jsonBody.error).toBe("You have raised 30 jobs with this form in the last 24 hours, which is the most it allows.");
      expect(res.jsonBody.code).toBe("job_entry_limit");
      expect(callsMatching(db.executeQuery, INSERT_JOB)).toHaveLength(0);
      expect(db.beginTransaction).not.toHaveBeenCalled();
    });
  });

  it("is refused for a caller the gate refuses", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "no" } });
    expect((await send({ buildingId: 3, title: "x" })).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("what the raiser reads back", () => {
  const row = { AcknowledgedAt: null, AssignedTo: "Fran Officer", BuildingID: 3, BuildingName: "Alpha House", CreatedAt: new Date("2026-12-01T01:00:00Z"), CreatedBy: "Una User", Description: "Water", JobID: 41, Priority: "Normal", Status: "Quote", Title: "Leak" };

  it("lists only the caller's jobs by the verified oid, never one named in the request", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.Jobs j/, rows: [row] }]);
    const res = (await getMyJobs({ ...get({ createdById: "oid-other" }), headers: new Headers() } as unknown as HttpRequest, ctx)) as { jsonBody: any };
    const call = callsMatching(db.executeQuery, /FROM dbo\.Jobs j/)[0];
    expect(call[1]).toMatch(/j\.CreatedById = @Oid/);
    expect(paramsOf(call).Oid).toBe("oid-una");
    expect(res.jsonBody.jobs[0]).toMatchObject({ id: 41, stage: "in_progress", stageLabel: "In progress" });
  });

  it("names no money column in what it selects, and says a quote stage is just in progress", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.Jobs j/, rows: [row] }]);
    const res = (await getMyJobs(get({}), ctx)) as { jsonBody: any };
    const sql = callsMatching(db.executeQuery, /FROM dbo\.Jobs j/)[0][1];
    expect(sql).not.toMatch(/Quote|Onccharge|Oncharge|Invoice|PurchaseOrder|Approved|Contractor/i);
    expect(JSON.stringify(res.jsonBody)).not.toMatch(/Quote|Awaiting Approval/);
  });

  it("is a 404 for a job someone else raised", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.Jobs j/, rows: [] }]);
    expect(((await getMyJob(get({ jobId: "41" }), ctx)) as { status: number }).status).toBe(404);
    expect(paramsOf(callsMatching(db.executeQuery, /FROM dbo\.Jobs j/)[0]).Oid).toBe("oid-una");
  });

  it("shows a timeline of fixed sentences and only photos that back no money record", async () => {
    money.moneyLinksOfJob.mockResolvedValue(new Map([[2, ["quote 7"]]]));
    routeQueries(db.executeQuery, [
      { match: /FROM dbo\.Jobs j/, rows: [row] },
      { match: /FROM dbo\.JobEvents/, rows: [{ CreatedAt: new Date("2026-12-02T01:00:00Z"), CreatedBy: "Fran Officer", EventType: "acknowledged", NewStatus: null }, { CreatedAt: new Date("2026-12-03T01:00:00Z"), CreatedBy: "Fran Officer", EventType: "status_change", NewStatus: "Quote" }] },
      { match: /FROM dbo\.Attachments/, rows: [{ BlobName: "attachments/jobs/41/0a1b2c3d-0000-4000-8000-000000000001.jpg", Id: 1, OriginalName: "lobby.jpg" }, { BlobName: "attachments/jobs/41/0a1b2c3d-0000-4000-8000-000000000002.jpg", Id: 2, OriginalName: "quote-scan.jpg" }, { BlobName: "attachments/jobs/99/0a1b2c3d-0000-4000-8000-000000000003.jpg", Id: 3, OriginalName: "another-job.jpg" }] },
    ]);
    const { jsonBody } = (await getMyJob(get({ jobId: "41" }), ctx)) as { jsonBody: any };
    expect(jsonBody.job.timeline.map((s: { label: string }) => s.label)).toEqual(["Raised", "Acknowledged", "Work started"]);
    expect(jsonBody.job.photos.map((p: { name: string }) => p.name)).toEqual(["lobby.jpg"]);
  });
});

describe("questions and replies on the raiser's own job", () => {
  const row = { AcknowledgedAt: null, AssignedTo: "Fran Officer", BuildingID: 3, BuildingName: "Alpha House", CreatedAt: new Date("2026-12-01T01:00:00Z"), CreatedBy: "Una User", Description: "Water", JobID: 41, NeedsInfo: 1, Priority: "Normal", Status: "New", Title: "Leak" };

  it("shows More information needed, and only the two note types, never an internal note", async () => {
    routeQueries(db.executeQuery, [
      { match: /FROM dbo\.Jobs j/, rows: [row] },
      {
        match: /EventType IN \(N'info_requested', N'raiser_reply'\)/,
        rows: [{ CreatedAt: new Date("2026-12-02T01:00:00Z"), CreatedBy: "Fran Officer", EventType: "info_requested", JobEventID: 7, Text: "Which floor?" }, { CreatedAt: new Date("2026-12-02T02:00:00Z"), CreatedBy: "Una User", EventType: "raiser_reply", JobEventID: 8, Text: "Level 2" }, { CreatedAt: new Date("2026-12-02T03:00:00Z"), CreatedBy: "Fran Officer", EventType: "comment", JobEventID: 9, Text: "Internal: Acme quoted $900" }],
      },
      { match: /FROM dbo\.JobEvents/, rows: [] },
    ]);
    const { jsonBody } = (await getMyJob(get({ jobId: "41" }), ctx)) as { jsonBody: any };
    expect(jsonBody.job.stage).toBe("more_info");
    expect(jsonBody.job.stageLabel).toBe("More information needed");
    expect(jsonBody.job.notes.map((n: { from: string; text: string }) => [n.from, n.text])).toEqual([["facilities", "Which floor?"], ["you", "Level 2"]]);
    expect(JSON.stringify(jsonBody)).not.toMatch(/Internal|\$900/);
    const sql = callsMatching(db.executeQuery, /EventType IN \(N'info_requested'/)[0][1];
    expect(sql).not.toMatch(/N'comment'/);
  });
});
