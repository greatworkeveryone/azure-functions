/// <reference types="jest" />
// The pack comes back with the control matrix as last signed, so the page can
// say which controls changed since. Read only; no migration.
jest.mock("@azure/functions", () => ({ app: { http: jest.fn() } }));
jest.mock("../auth", () => ({
  AppRole: { CFO: "cfo", DIRECTOR: "director" },
  extractToken: jest.fn(() => "token"),
  requireRole: jest.fn(async () => null),
  unauthorizedResponse: () => ({ status: 401 }),
  verifiedIdentityFromRequest: jest.fn(async () => ({ oid: "oid-pack-test" })),
}));
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn(async () => ({})), executeQuery: jest.fn(async () => []) }));
import { getFinanceControlsPack } from "../functions/getFinanceControlsPack";
import { executeQuery } from "../db";

const query = executeQuery as jest.Mock;
const context = { error: jest.fn() } as never;
const call = () => getFinanceControlsPack({ headers: { get: () => "Bearer t" } } as never, context);

beforeEach(() => query.mockReset());

it("returns the newest sign-off's matrix, and reads only", async () => {
  const signed = [{ enforcement: "old.ts", evidence: "e", proof: "p", rule: "Old rule" }];
  query.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("TOP (1) SnapshotJson") ? [{ SnapshotJson: JSON.stringify({ matrix: signed }) }] : []));
  const res = await call();
  expect(res.status).toBe(200);
  expect((res.jsonBody as { lastSignedMatrix: unknown }).lastSignedMatrix).toEqual(signed);
  expect(query.mock.calls.some((c) => /INSERT|UPDATE|DELETE|MERGE/.test(String(c[1])))).toBe(false);
});

it("returns null when nothing has been signed", async () => {
  query.mockResolvedValue([]);
  const res = await call();
  expect(res.status).toBe(200);
  expect((res.jsonBody as { lastSignedMatrix: unknown }).lastSignedMatrix).toBeNull();
});
