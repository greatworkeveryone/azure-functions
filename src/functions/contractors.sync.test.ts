/// <reference types="jest" />
// REV-07: a changed email or ABN arriving from the myBuildings sync starts the SECA-04 hold, attributed to
// the sync rather than a person, so nobody can tick past it as its editor. DB and myBuildings mocked.
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({ id: "connection" }),
  executeQuery: jest.fn(),
}));
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return { ...actual, extractToken: jest.fn().mockReturnValue("mock-token"), requireRole: jest.fn().mockResolvedValue(null) };
});
jest.mock("../mybuildings-client", () => ({ createOrUpdateContractors: jest.fn(), fetchAllContractors: jest.fn() }));
jest.mock("../ledger", () => ({ record: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../ledger/actor", () => ({ resolveLedgerActor: jest.fn(async () => ({ kind: "user", name: "Manager", role: "facilities_approval", userId: 1 })) }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

const db = require("../db") as { executeQuery: jest.Mock };
const myb = require("../mybuildings-client") as { fetchAllContractors: jest.Mock };
const ledger = require("../ledger") as { record: jest.Mock };
type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ jsonBody?: unknown; status?: number }>;
require("./contractors");
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
const hit = app.http.mock.calls.find((c: unknown[]) => c[0] === "syncContractors");
const sync = (hit?.[1] as { handler: Handler }).handler;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const request = { headers: { get: () => null }, query: new URLSearchParams() } as unknown as HttpRequest;

const updates = () => db.executeQuery.mock.calls.filter((c: unknown[]) => /UPDATE Contractors SET/.test(String(c[1])));
const param = (call: unknown[], name: string) => (call[2] as { name: string; value: unknown }[]).find((p) => p.name === name)?.value;

const STORED_DEFAULTS = {
  Active: true, ContactFirstName: null, ContactLastName: null, ContractorCategory: null, ContractorComments: null,
  MobileNumber: null, PhoneNumber: null, Suspended: false, ThirdPartySystem_ContractorID: null,
};
type StoredRow = Partial<Record<string, unknown>> & { ABN: string | null; EmailAddress: string | null };
function existingContractor(row: StoredRow) {
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/FROM Contractors WHERE ContractorID/.test(sql) ? [{ Id: 1, EditedSinceSync: 0, ...STORED_DEFAULTS, ...row }] : []));
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MYBUILDINGS_CONTRACTOR_PUSH;
});

describe("syncContractors", () => {
  it("starts the hold, attributed to the sync, when the email changes", async () => {
    existingContractor({ ABN: "123", EmailAddress: "old@acme.example" });
    myb.fetchAllContractors.mockResolvedValue([{ ABN: "123", ContractorID: 3, ContractorName: "Acme", EmailAddress: "new@evil.example" }]);
    expect((await sync(request, ctx)).status).toBe(200);
    const [update] = updates();
    expect(String(update[1])).toMatch(/ContactChangedAt=SYSUTCDATETIME\(\), ContactChangedBy=@ChangedBy, ContactChangedByOid=NULL/);
    expect(String(update[1])).toMatch(/ContactConfirmedAt=NULL/);
    expect(param(update, "ChangedBy")).toBe("myBuildings sync");
  });

  it("starts the hold when the ABN changes", async () => {
    existingContractor({ ABN: "123", EmailAddress: "a@acme.example" });
    myb.fetchAllContractors.mockResolvedValue([{ ABN: "999", ContractorID: 3, EmailAddress: "a@acme.example" }]);
    await sync(request, ctx);
    expect(String(updates()[0][1])).toMatch(/ContactChangedAt=SYSUTCDATETIME\(\)/);
  });

  it("leaves the hold alone when neither changed (a case or space difference is not a change)", async () => {
    existingContractor({ ABN: "123", EmailAddress: "A@Acme.example" });
    myb.fetchAllContractors.mockResolvedValue([{ ABN: "123 ", ContractorID: 3, EmailAddress: "a@acme.example " }]);
    await sync(request, ctx);
    expect(String(updates()[0][1])).not.toMatch(/ContactChangedAt/);
    expect(param(updates()[0], "ChangedBy")).toBeUndefined();
  });

  describe("a contractor edited in Floorplan after the last sync (BL-8)", () => {
    const edited = { ABN: "123", ContractorName: "Acme (typed here)", EditedSinceSync: 1, EmailAddress: "typed@acme.example" };
    const upstream = { ABN: "123", ContractorID: 3, ContractorName: "Acme", EmailAddress: "old@acme.example" };

    it("keeps its details when the push is off", async () => {
      process.env.MYBUILDINGS_CONTRACTOR_PUSH = "false";
      existingContractor(edited);
      myb.fetchAllContractors.mockResolvedValue([upstream]);
      const res = await sync(request, ctx);
      expect(updates()).toHaveLength(0);
      expect(ledger.record).not.toHaveBeenCalled();
      expect((res.jsonBody as { heldForFloorplanEdits: unknown }).heldForFloorplanEdits).toEqual([{ ContractorID: 3, ContractorName: "Acme (typed here)" }]);
    });

    it("is overwritten as before when the push is on, because myBuildings already holds the edit", async () => {
      existingContractor(edited);
      myb.fetchAllContractors.mockResolvedValue([upstream]);
      const res = await sync(request, ctx);
      expect(updates()).toHaveLength(1);
      expect((res.jsonBody as { heldForFloorplanEdits: unknown[] }).heldForFloorplanEdits).toEqual([]);
    });
  });

  it("ledgers each changed field with its before and after, and nothing for an unchanged row", async () => {
    existingContractor({ ABN: "123", ContractorName: "Acme", EmailAddress: "old@acme.example" });
    myb.fetchAllContractors.mockResolvedValue([{ ABN: "123", ContractorID: 3, ContractorName: "Acme Pty", EmailAddress: "old@acme.example" }]);
    const res = await sync(request, ctx);
    expect(ledger.record).toHaveBeenCalledTimes(1);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "contractor.sync",
      after: { ContractorName: "Acme Pty" },
      before: { ContractorName: "Acme" },
      subject: { id: 3, type: "contractor" },
    }));
    expect((res.jsonBody as { changed: number }).changed).toBe(1);

    ledger.record.mockClear();
    existingContractor({ ABN: "123", ContractorName: "Acme", EmailAddress: "old@acme.example" });
    myb.fetchAllContractors.mockResolvedValue([{ ABN: "123", ContractorID: 3, ContractorName: "Acme", EmailAddress: "old@acme.example" }]);
    await sync(request, ctx);
    expect(ledger.record).not.toHaveBeenCalled();
  });
});
