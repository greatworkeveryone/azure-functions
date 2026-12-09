/// <reference types="jest" />
// Post-event inspections (migration 214): create stores the reason, label and event with bound parameters,
// refuses bad values, treats a body without the fields as routine, and the read carries them back.
import type { InvocationContext } from "@azure/functions";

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
jest.mock("../blob-storage", () => ({ generateReadSasUrl: jest.fn(() => "https://blob/x") }));

import { createInspection } from "./inspections";
import { callsMatching, paramsOf, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { createRequestConnection: jest.Mock; executeQuery: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const INSERT = /INSERT INTO dbo\.Inspections/;
const row = { ArchivedAt: null, BuildingId: 3, BuildingName: "Tower", CreatedAt: new Date(), CreatedById: "oid-una", CreatedByName: "Una", EventLabel: "Cyclone, 12 Dec", Id: 8, LastModifiedAt: new Date(), MajorEventId: 4, Reason: "post_event", Revision: 1, Status: "draft", Title: null };
const create = (body: Record<string, unknown>) => createInspection(post({ BuildingId: 3, ...body }), ctx) as Promise<{ jsonBody: any; status: number }>;

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "u@example.com", name: "Una", oid: "oid-una" });
  db.createRequestConnection.mockResolvedValue({});
  routeQueries(db.executeQuery, [
    { match: INSERT, rows: [{ Id: 8 }] },
    { match: /FROM dbo\.MajorEvents/, rows: [{ EventId: 4 }] },
    { match: /FROM dbo\.Inspections i\s+JOIN/, rows: [row] },
  ]);
});

describe("createInspection reason", () => {
  it("stores a post-event reason, label and event as bound parameters and reads them back", async () => {
    const res = await create({ EventLabel: "Cyclone, 12 Dec", MajorEventId: 4, Reason: "post_event" });
    expect(res.status).toBe(200);
    expect(paramsOf(callsMatching(db.executeQuery, INSERT)[0])).toMatchObject({ EventLabel: "Cyclone, 12 Dec", MajorEventId: 4, Reason: "post_event" });
    expect(res.jsonBody.inspection).toMatchObject({ eventLabel: "Cyclone, 12 Dec", majorEventId: 4, reason: "post_event" });
  });

  it("a body with none of the fields (an older saved draft) is routine", async () => {
    await create({});
    expect(paramsOf(callsMatching(db.executeQuery, INSERT)[0])).toMatchObject({ EventLabel: null, MajorEventId: null, Reason: "routine" });
  });

  it.each([[{ Reason: "party" }], [{ EventLabel: "x".repeat(121), Reason: "post_event" }], [{ MajorEventId: 1.5, Reason: "post_event" }]])("refuses %j with 400 and writes nothing", async (body) => {
    expect((await create(body)).status).toBe(400);
    expect(callsMatching(db.executeQuery, INSERT)).toHaveLength(0);
  });

  it("refuses an event that is not in Floorplan", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.MajorEvents/, rows: [] }]);
    expect((await create({ MajorEventId: 99, Reason: "post_event" })).status).toBe(400);
    expect(callsMatching(db.executeQuery, INSERT)).toHaveLength(0);
  });
});
