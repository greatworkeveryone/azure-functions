/// <reference types="jest" />
// U4: a dangerous email takes no money action until a manager has approved it with a reason, and with the
// emailScreening flag off the three money handlers behave exactly as before and never read a screening table.
import { HttpRequest, InvocationContext } from "@azure/functions";
import { resetFeatureFlagCache } from "../features/flags";
import { resetKnownWorldCache } from "../emailScreening/known";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn(), closeConnection: jest.fn(), commitTransaction: jest.fn(), createRequestConnection: jest.fn(), executeQuery: jest.fn(), rollbackTransaction: jest.fn(),
}));
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    requireRole: jest.fn(),
    rolesForRequest: jest.fn(),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn(),
  };
});
jest.mock("../blob-storage", () => ({ generateReadSasUrl: jest.fn() }));
jest.mock("../graph", () => ({ graphFetchEmails: jest.fn() }));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true }) }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));
jest.mock("../jobStatusHelpers", () => ({ advanceJobStatus: jest.fn() }));
jest.mock("../planner", () => ({ resolveActivePlannerTasks: jest.fn().mockResolvedValue(undefined) }));

const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { beginTransaction: jest.Mock; commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ jsonBody?: any; status?: number }>;
const { promoteEmailToInvoice, promoteEmailToQuote, recordEmailQuoteDecision } = require("./emails") as Record<string, Handler>;

type Route = { match: RegExp; rows?: Record<string, unknown>[] };
const request = (body: unknown) => ({ headers: { get: () => null }, json: jest.fn().mockResolvedValue(body), query: new URLSearchParams() }) as unknown as HttpRequest;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const CALLER = { email: "fran@example.com", name: "Fran Manager", oid: "fran-oid" };

const FLAG_ON: Route = { match: /FROM dbo\.FeatureFlags/, rows: [{ FeatureKey: "emailScreening", RoleName: "director", Visibility: "enabled" }] };
const stored = (level: string): Route => ({
  match: /FROM dbo\.EmailScreenings s/,
  rows: [{ CreatedAt: new Date(), EmailId: 42, Findings: JSON.stringify([{ code: "link_text_mismatch", detail: "x", severity: "danger" }]), Level: level, ScreeningId: 900, ToneLabels: null, ToneRefusal: null, ToneStatus: "ok" }],
});
const OVERRIDE: Route = { match: /FROM dbo\.EmailScreeningOverrides/, rows: [{ ActorName: "Mo", EmailId: 42, OverrideId: 1, Reason: "Phoned them", ScreeningId: 900 }] };

const APP_USER: Route = { match: /FROM dbo\.AppUsers WHERE EntraOid/, rows: [{ UserID: 21 }] };
const JOB_BUILDING: Route = { match: /SELECT BuildingID FROM Jobs WHERE JobID/, rows: [{ BuildingID: 5 }] };
const JOB: Route = { match: /SELECT j\.JobID, j\.Status, j\.IsInternal, j\.IsArchived/, rows: [{ BuildingID: 5, HasApprovedQuote: 1, IsArchived: false, IsContract: false, IsInternal: false, JobID: 9, Status: "Work" }] };
const EMAIL_Q: Route = { match: /SELECT EmailID, MatchedJobID, ReceivedAt, AIClassification, FromAddress/, rows: [{ AIClassification: "quote", EmailID: 42, FromAddress: "acme@acme.example", MatchedJobID: 9, ReceivedAt: new Date("2026-10-10T00:00:00Z"), SenderAuthenticated: true, Source: "graph" }] };
const EMAIL_I: Route = { match: /SELECT EmailID, FromAddress, Source, SenderAuthenticated FROM Emails/, rows: [{ EmailID: 42, FromAddress: "acme@acme.example", SenderAuthenticated: true, Source: "graph" }] };
const CONTRACTOR: Route = { match: /SELECT EmailAddress FROM dbo\.Contractors/, rows: [{ EmailAddress: "acme@acme.example" }] };
const CONTRACTOR_NAME: Route = { match: /SELECT ContractorName FROM dbo\.Contractors/, rows: [{ ContractorName: "Acme" }] };
const QUOTE_INSERT: Route = { match: /INSERT INTO Quotes/, rows: [{ QuoteID: 7 }] };
const INVOICE_INSERT: Route = { match: /INSERT INTO JobInvoices/, rows: [{ JobInvoiceID: 5 }] };
const EMAIL_D: Route = { match: /SELECT EmailID, FromAddress, Status/, rows: [{ Body: "Approved.", EmailID: 42, FromAddress: "dana@example.com", MatchedJobID: 9, ReceivedAt: new Date("2026-10-02T00:00:00Z"), SenderAuthenticated: true, Source: "graph", Status: "new" }] };
const QUOTE_D: Route = { match: /SELECT Status, JobID, DirectorEmailSentTo, DirectorEmailSentAt FROM Quotes/, rows: [{ DirectorEmailSentAt: new Date("2026-10-01T00:00:00Z"), DirectorEmailSentTo: JSON.stringify(["dana@example.com"]), JobID: 9, Status: "awaiting_director" }] };
const DIRECTOR: Route = { match: /FROM AppUsers/, rows: [{ DisplayName: "Dana Director", UserID: 31 }] };
const FLIP: Route = { match: /UPDATE Emails/, rows: [{ EmailID: 42 }] };
const HELPER_QUOTE: Route = { match: /SELECT JobID, QuoteNumber/, rows: [{ ContractorName: "Acme", JobID: 9, QuoteNumber: "QT-9-1", Status: "awaiting_director" }] };
const HELPER_WRITES: Route[] = [
  { match: /UPDATE Quotes/, rows: [{ QuoteID: 7 }] },
  { match: /SELECT\s+QuoteID, JobID/, rows: [{ Amount: 5000, ContractorID: 3, ContractorName: "Acme", Currency: "AUD", JobID: 9, QuoteID: 7, QuoteNumber: "QT-9-1", Status: "approved" }] },
];

function mockSql(routes: Route[]): void {
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => routes.find((r) => r.match.test(sql))?.rows ?? []);
}
const ran = (re: RegExp) => db.executeQuery.mock.calls.some((c: unknown[]) => re.test(String(c[1])));

const QUOTE = [APP_USER, EMAIL_Q, JOB, QUOTE_INSERT, CONTRACTOR, CONTRACTOR_NAME];
const INVOICE = [APP_USER, EMAIL_I, JOB, INVOICE_INSERT, CONTRACTOR, CONTRACTOR_NAME];
const DECISION = [APP_USER, JOB_BUILDING, EMAIL_D, QUOTE_D, DIRECTOR, FLIP, HELPER_QUOTE, ...HELPER_WRITES];
const promoteQuote = () => promoteEmailToQuote(request({ Amount: 500, ContractorID: 3, ContractorName: "Acme", EmailID: 42, JobID: 9 }), ctx);
const promoteInvoice = () => promoteEmailToInvoice(request({ Amount: 500, ContractorID: 3, ContractorName: "Acme", EmailID: 42, InvoiceNumber: "A1", JobID: 9 }), ctx);
const decide = () => recordEmailQuoteDecision(request({ Decision: "approved", EmailID: 42, QuoteID: 7 }), ctx);

beforeEach(() => {
  jest.clearAllMocks();
  resetFeatureFlagCache();
  resetKnownWorldCache();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  process.env.EMAIL_REPLY_DECISIONS_ENABLED = "true";
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue(CALLER);
  auth.rolesForRequest.mockResolvedValue(["accounts_manager"]);
  db.beginTransaction.mockResolvedValue(undefined);
  db.commitTransaction.mockResolvedValue(undefined);
  db.rollbackTransaction.mockResolvedValue(undefined);
  db.createRequestConnection.mockResolvedValue({ id: "connection" });
});
afterEach(() => jest.restoreAllMocks());

describe.each([
  ["promoteEmailToQuote", promoteQuote, QUOTE, /INSERT INTO Quotes/],
  ["promoteEmailToInvoice", promoteInvoice, INVOICE, /INSERT INTO JobInvoices/],
] as const)("%s", (_name, act, happy, INSERT) => {
  it("with the flag off acts exactly as before, even when a danger screening exists, and reads no screening table", async () => {
    mockSql([stored("danger"), ...happy]);
    expect((await act()).status).toBe(200);
    expect(ran(INSERT)).toBe(true);
    expect(ran(/EmailScreening/)).toBe(false);
  });

  it("refuses a danger email with 422 and the reasons, writing nothing", async () => {
    mockSql([FLAG_ON, stored("danger"), ...happy]);
    const res = await act();
    expect(res.status).toBe(422);
    expect(res.jsonBody).toMatchObject({ code: "email_screening_danger", emailId: 42, screeningId: 900 });
    expect(res.jsonBody.reasons[0].title).toMatch(/shows one website/);
    expect(ran(INSERT)).toBe(false);
    expect(ran(/UPDATE Emails/)).toBe(false);
    expect(db.beginTransaction).not.toHaveBeenCalled();
  });

  it("goes ahead once a manager has approved that screening with a reason", async () => {
    mockSql([FLAG_ON, stored("danger"), OVERRIDE, ...happy]);
    expect((await act()).status).toBe(200);
    expect(ran(INSERT)).toBe(true);
  });

  it("only warns on caution, and passes clear", async () => {
    mockSql([FLAG_ON, stored("caution"), ...happy]);
    expect((await act()).status).toBe(200);
    resetFeatureFlagCache();
    mockSql([FLAG_ON, stored("clear"), ...happy]);
    expect((await act()).status).toBe(200);
  });

  it("refuses with 503 and a plain message when the screening step cannot run, writing nothing and logging an error", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (/EmailScreening/.test(sql)) throw new Error("Invalid object name");
      return [FLAG_ON, ...happy].find((r) => r.match.test(sql))?.rows ?? [];
    });
    const res = await act();
    expect(res.status).toBe(503);
    expect(res.jsonBody).toEqual({ code: "email_screening_unavailable", error: "We couldn't check this email for risk just now. Try again in a minute." });
    expect(ran(INSERT)).toBe(false);
    expect(db.beginTransaction).not.toHaveBeenCalled();
    expect(ctx.error).toHaveBeenCalledWith(expect.stringContaining("email 42"));
  });

  it("still goes ahead when the flag table itself cannot be read (the flag counts as off)", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (/FROM dbo\.FeatureFlags/.test(sql)) throw new Error("timeout");
      return happy.find((r) => r.match.test(sql))?.rows ?? [];
    });
    expect((await act()).status).toBe(200);
  });
});

describe("recordEmailQuoteDecision", () => {
  it("with the flag off, records the decision as before and reads no screening table", async () => {
    mockSql([stored("danger"), ...DECISION]);
    expect((await decide()).status).toBe(200);
    expect(ran(/EmailScreening/)).toBe(false);
  });

  it("refuses to take a dangerous email as the director's decision, and ledgers the refusal", async () => {
    mockSql([FLAG_ON, stored("danger"), ...DECISION]);
    const res = await decide();
    expect(res.status).toBe(422);
    expect(res.jsonBody.code).toBe("email_screening_danger");
    expect(ran(/UPDATE Quotes/)).toBe(false);
    expect(ran(/UPDATE Emails/)).toBe(false);
    const ledger = db.executeQuery.mock.calls.filter((c: unknown[]) => /INSERT INTO dbo\.DecisionLedger/.test(String(c[1])));
    expect(ledger).toHaveLength(1);
    expect(JSON.stringify(ledger[0][2])).toContain("email_screening_danger");
  });

  it("refuses with 503 when the screening step cannot run, changing nothing", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (/EmailScreening/.test(sql)) throw new Error("Invalid object name");
      return [FLAG_ON, ...DECISION].find((r) => r.match.test(sql))?.rows ?? [];
    });
    const res = await decide();
    expect(res.status).toBe(503);
    expect(res.jsonBody.code).toBe("email_screening_unavailable");
    expect(ran(/UPDATE Quotes/)).toBe(false);
    expect(ran(/UPDATE Emails/)).toBe(false);
  });

  it("goes ahead after a manager's override", async () => {
    mockSql([FLAG_ON, stored("danger"), OVERRIDE, ...DECISION]);
    expect((await decide()).status).toBe(200);
  });
});
