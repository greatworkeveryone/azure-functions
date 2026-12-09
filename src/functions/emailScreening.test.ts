/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";
import { resetFeatureFlagCache } from "../features/flags";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn() }));
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    extractToken: jest.fn().mockReturnValue("tok"),
    requireRole: jest.fn().mockResolvedValue(null),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: {} }),
    verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ email: "m@co.example", name: "Mo Manager", oid: "oid-m" }),
  };
});
jest.mock("../ledger/actor", () => ({ resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Mo Manager", role: "facilities_manager", userId: 12 }) }));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true, retryAfterMs: 0 }) }));

const db = jest.requireMock("../db") as { executeQuery: jest.Mock };
const auth = jest.requireMock("../auth") as { requireRole: jest.Mock };
const { getEmailScreenings, overrideEmailScreening, OVERRIDE_ROLES } = require("./emailScreening") as typeof import("./emailScreening");

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const get = (ids: string) => ({ headers: { get: () => null }, query: new URLSearchParams({ emailIds: ids }) }) as unknown as HttpRequest;
const post = (body: unknown) => ({ headers: { get: () => null }, json: jest.fn().mockResolvedValue(body), query: new URLSearchParams() }) as unknown as HttpRequest;

const row = (id: number, level: string, findings: unknown[] = []) => ({
  CreatedAt: new Date("2026-12-10T00:00:00Z"), EmailId: id, Findings: JSON.stringify(findings), Level: level, ScreeningId: id * 10, ToneLabels: null, ToneRefusal: null, ToneStatus: "ok",
});

function setup(opts: { flag?: boolean; latest?: Record<string, unknown>[]; overrides?: Record<string, unknown>[]; fail?: boolean } = {}) {
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
    if (/FROM dbo\.FeatureFlags/.test(sql)) return opts.flag === false ? [] : [{ FeatureKey: "emailScreening", RoleName: "facilities_manager", Visibility: "enabled" }];
    if (opts.fail) throw new Error("Invalid object name 'dbo.EmailScreenings'");
    if (/FROM dbo\.EmailScreenings s/.test(sql)) return opts.latest ?? [];
    if (/FROM dbo\.EmailScreeningOverrides/.test(sql)) return opts.overrides ?? [];
    if (/INSERT INTO dbo\.EmailScreeningOverrides/.test(sql)) return [{ OverrideId: 3 }];
    return [];
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  resetFeatureFlagCache();
  auth.requireRole.mockResolvedValue(null);
});

describe("getEmailScreenings", () => {
  it("with the flag off answers enabled:false and reads no screening table", async () => {
    setup({ flag: false });
    const res = await getEmailScreenings(get("1,2"), ctx);
    expect(res.jsonBody).toEqual({ available: true, enabled: false, screenings: [] });
    expect(db.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("is limited to the roles that can read Incoming", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: {} });
    expect((await getEmailScreenings(get("1"), ctx)).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("returns each email's newest screening with plain titles and advice, and any override", async () => {
    setup({
      latest: [row(1, "danger", [{ code: "link_text_mismatch", detail: "shows a.com but goes to b.com", severity: "danger" }]), row(2, "clear")],
      overrides: [{ ActorName: "Mo", EmailId: 1, OverrideId: 1, Reason: "Phoned the contractor", ScreeningId: 10, CreatedAt: new Date("2026-12-10T01:00:00Z") }],
    });
    const body = (await getEmailScreenings(get("1,2,2,x,-4"), ctx)).jsonBody as { enabled: boolean; screenings: Record<string, any>[] };
    expect(body.enabled).toBe(true);
    const [first, second] = body.screenings;
    expect(first).toMatchObject({ emailId: 1, headline: expect.stringContaining("looks unsafe"), level: "danger", override: { actorName: "Mo", reason: "Phoned the contractor" } });
    expect(first.reasons[0]).toMatchObject({ code: "link_text_mismatch", detail: "shows a.com but goes to b.com", title: "A link shows one website but goes to another." });
    expect(second).toMatchObject({ emailId: 2, headline: "No warning signs found", level: "clear", override: null });
    expect(JSON.parse((db.executeQuery.mock.calls.find((c) => /FROM dbo\.EmailScreenings s/.test(String(c[1])))![2] as { value: string }[])[0].value)).toEqual([1, 2]);
  });

  it("shows 'Not screened' for a failed attempt", async () => {
    setup({ latest: [row(1, "unscreened")] });
    const body = (await getEmailScreenings(get("1"), ctx)).jsonBody as { screenings: { headline: string; level: string }[] };
    expect(body.screenings[0]).toMatchObject({ headline: "Not screened", level: "unscreened" });
  });

  it("answers 200 'not available' when the tables are missing, so the page still loads", async () => {
    setup({ fail: true });
    const res = await getEmailScreenings(get("1"), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ available: false, enabled: true, screenings: [] });
  });

  it("refuses an absurd number of ids", async () => {
    setup();
    const ids = Array.from({ length: 101 }, (_, i) => i + 1).join(",");
    expect((await getEmailScreenings(get(ids), ctx)).status).toBe(400);
  });
});

describe("overrideEmailScreening", () => {
  const reason = "Phoned Acme on the number we hold; they confirmed.";

  it("is for managers and above only", () => {
    expect([...OVERRIDE_ROLES].sort()).toEqual(["accounts_manager", "facilities_manager"]);
  });

  it("refuses a role the gate turns away, without reading anything", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: {} });
    expect((await overrideEmailScreening(post({ EmailID: 1, Reason: reason }), ctx)).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it.each([
    ["no email id", { Reason: reason }],
    ["a fractional id", { EmailID: 1.5, Reason: reason }],
    ["no reason", { EmailID: 1 }],
    ["a reason that is only spaces", { EmailID: 1, Reason: "              " }],
    ["a one-word reason", { EmailID: 1, Reason: "ok" }],
    ["a reason over 500 characters", { EmailID: 1, Reason: "x".repeat(501) }],
  ])("400 for %s", async (_label, body) => {
    setup({ latest: [row(1, "danger")] });
    expect((await overrideEmailScreening(post(body), ctx)).status).toBe(400);
  });

  it("409 when the flag is off, and when the email is not dangerous", async () => {
    setup({ flag: false });
    expect((await overrideEmailScreening(post({ EmailID: 1, Reason: reason }), ctx)).status).toBe(409);
    resetFeatureFlagCache();
    setup({ latest: [row(1, "caution")] });
    expect((await overrideEmailScreening(post({ EmailID: 1, Reason: reason }), ctx)).status).toBe(409);
  });

  it("appends one row naming the person, their role, the reason and the screening it covers", async () => {
    setup({ latest: [row(1, "danger")] });
    const res = await overrideEmailScreening(post({ EmailID: 1, Reason: ` ${reason} ` }), ctx);
    expect(res).toMatchObject({ jsonBody: { alreadyOverridden: false, overrideId: 3 }, status: 200 });
    const insert = db.executeQuery.mock.calls.find((c) => /INSERT INTO dbo\.EmailScreeningOverrides/.test(String(c[1])))!;
    const params = Object.fromEntries((insert[2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));
    expect(params).toMatchObject({ ActorName: "Mo Manager", ActorOid: "oid-m", ActorRole: "facilities_manager", EmailId: 1, Level: "danger", Reason: reason, ScreeningId: 10 });
  });

  it("is idempotent: a second approval of the same screening adds nothing", async () => {
    setup({ latest: [row(1, "danger")], overrides: [{ ActorName: "x", EmailId: 1, OverrideId: 9, Reason: "r", ScreeningId: 10 }] });
    const res = await overrideEmailScreening(post({ EmailID: 1, Reason: reason }), ctx);
    expect(res.jsonBody).toEqual({ alreadyOverridden: true, overrideId: 9 });
    expect(db.executeQuery.mock.calls.some((c) => /INSERT INTO dbo\.EmailScreeningOverrides/.test(String(c[1])))).toBe(false);
  });
});
