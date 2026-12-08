/// <reference types="jest" />
// BL-10: the work-request mirror keeps a stored building, tenant or contact name when the upstream one is blank,
// and tells the sync whether the row was new, changed or only re-stamped.
jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({ executeQuery: jest.fn() }));
jest.mock("../mybuildings-client", () => ({}));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

import type { Connection } from "tedious";
import { upsertWorkRequest } from "./workRequests";

const db = require("../db") as { executeQuery: jest.Mock };
const conn = {} as Connection;
const wr = { BuildingName: "", ContactName: "  ", TenantName: undefined, WorkRequestID: 9 } as never;

beforeEach(() => jest.clearAllMocks());

it("an upstream row with a blank name leaves the stored name alone", async () => {
  db.executeQuery.mockResolvedValue([{ MergeAction: "UPDATE", RowChanged: 0 }]);
  await upsertWorkRequest(conn, wr);
  const sql = String(db.executeQuery.mock.calls[0][1]);
  for (const col of ["BuildingName", "TenantName", "ContactName"]) {
    expect(sql).toMatch(new RegExp(`${col}=COALESCE\\(NULLIF\\(LTRIM\\(RTRIM\\(@${col}\\)\\), ''\\), target\\.${col}\\)`));
  }
});

it("reports inserted, changed and unchanged", async () => {
  db.executeQuery.mockResolvedValueOnce([{ MergeAction: "INSERT", RowChanged: 1 }]);
  expect(await upsertWorkRequest(conn, wr)).toBe("inserted");
  db.executeQuery.mockResolvedValueOnce([{ MergeAction: "UPDATE", RowChanged: 1 }]);
  expect(await upsertWorkRequest(conn, wr)).toBe("changed");
  db.executeQuery.mockResolvedValueOnce([{ MergeAction: "UPDATE", RowChanged: 0 }]);
  expect(await upsertWorkRequest(conn, wr)).toBe("unchanged");
});
