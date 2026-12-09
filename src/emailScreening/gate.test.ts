import { resetFeatureFlagCache } from "../features/flags";
import { emailScreeningRefusal } from "./gate";
import { resetKnownWorldCache } from "./known";

jest.mock("../db", () => ({ executeQuery: jest.fn() }));
const db = jest.requireMock("../db") as { executeQuery: jest.Mock };
const connection = {} as never;

const finding = (code: string, severity: string) => ({ code, detail: "x", severity });
const stored = (level: string, findings: unknown[] = [], id = 9) => ({
  CreatedAt: new Date(), EmailId: 5, Findings: JSON.stringify(findings), Level: level, ScreeningId: id, ToneLabels: null, ToneRefusal: null, ToneStatus: "ok",
});

function setup(opts: { flag?: boolean; latest?: Record<string, unknown>[]; overrides?: Record<string, unknown>[]; email?: Record<string, unknown>[] }) {
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
    if (/FROM dbo\.FeatureFlags/.test(sql)) return opts.flag === false ? [] : [{ FeatureKey: "emailScreening", RoleName: "director", Visibility: "enabled" }];
    if (/FROM dbo\.EmailScreenings s/.test(sql)) return opts.latest ?? [];
    if (/FROM dbo\.EmailScreeningOverrides/.test(sql)) return opts.overrides ?? [];
    if (/FROM dbo\.Emails e/.test(sql)) return opts.email ?? [];
    if (/INSERT INTO dbo\.EmailScreenings/.test(sql)) return [{ ScreeningId: 77 }];
    return [];
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  resetFeatureFlagCache();
  resetKnownWorldCache();
});

describe("emailScreeningRefusal", () => {
  it("lets everything through, having read only the flag table, while the flag is off", async () => {
    setup({ flag: false, latest: [stored("danger")] });
    expect(await emailScreeningRefusal(connection, 5)).toBeNull();
    expect(db.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("lets clear and caution through", async () => {
    setup({ latest: [stored("caution", [finding("link_unfamiliar", "caution")])] });
    expect(await emailScreeningRefusal(connection, 5)).toBeNull();
    resetFeatureFlagCache();
    setup({ latest: [stored("clear")] });
    expect(await emailScreeningRefusal(connection, 5)).toBeNull();
  });

  it("refuses a danger result with plain reasons and 422", async () => {
    setup({ latest: [stored("danger", [finding("sender_homoglyph", "danger"), finding("link_unfamiliar", "info")])] });
    const refusal = await emailScreeningRefusal(connection, 5);
    expect(refusal?.status).toBe(422);
    expect(refusal?.body).toMatchObject({ code: "email_screening_danger", emailId: 5, screeningId: 9 });
    expect((refusal?.body as any).reasons).toEqual([{ advice: expect.stringContaining("phone"), code: "sender_homoglyph", title: expect.stringContaining("look like one we know") }]);
    expect(refusal?.body.error).toMatch(/manager/i);
  });

  it("goes ahead once a manager's override exists for that very screening", async () => {
    setup({ latest: [stored("danger", [finding("sender_homoglyph", "danger")])], overrides: [{ ActorName: "M", EmailId: 5, OverrideId: 1, Reason: "Phoned them", ScreeningId: 9 }] });
    expect(await emailScreeningRefusal(connection, 5)).toBeNull();
    const overrideCall = db.executeQuery.mock.calls.find((c) => /EmailScreeningOverrides/.test(String(c[1])))!;
    expect(JSON.parse((overrideCall[2] as { value: string }[])[0].value)).toEqual([9]);
  });

  it("screens an unscreened email on the spot with plain code only, stores it, and then judges it", async () => {
    setup({
      email: [{ AIParsedData: null, AttachmentBlobs: JSON.stringify(["emails/x/invoice.pdf.exe"]), AuthenticationResults: null, Body: "hi", EmailID: 5, FromAddress: "a@x.example", FromName: null, SenderAuthenticated: false, Source: "graph", Subject: "s" }],
    });
    const refusal = await emailScreeningRefusal(connection, 5);
    expect((refusal?.body as any).screeningId).toBe(77);
    const insert = db.executeQuery.mock.calls.find((c) => /INSERT INTO dbo\.EmailScreenings/.test(String(c[1])))!;
    const params = Object.fromEntries((insert[2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));
    expect(params).toMatchObject({ Level: "danger", ScreenedBy: "gate", ToneStatus: "skipped", PromptVersion: null });
  });

  it("re-screens when the last attempt was a 'not screened' marker", async () => {
    setup({ latest: [stored("unscreened")], email: [{ Body: "hi", EmailID: 5, FromAddress: "a@x.example", Source: "graph", SenderAuthenticated: true, AuthenticationResults: "Authentication-Results: dmarc=pass header.from=x.example", Subject: "s" }] });
    expect(await emailScreeningRefusal(connection, 5)).toBeNull();
    expect(db.executeQuery.mock.calls.some((c) => /INSERT INTO dbo\.EmailScreenings/.test(String(c[1])))).toBe(true);
  });

  it("refuses with 503 and a plain message, logging an error, when the check itself cannot run", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (/FROM dbo\.FeatureFlags/.test(sql)) return [{ FeatureKey: "emailScreening", RoleName: "director", Visibility: "enabled" }];
      throw new Error("Invalid object name 'dbo.EmailScreenings'");
    });
    const logError = jest.fn();
    const refusal = await emailScreeningRefusal(connection, 5, logError);
    expect(refusal).toEqual({ body: { code: "email_screening_unavailable", error: "We couldn't check this email for risk just now. Try again in a minute." }, status: 503 });
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("email 5"));
  });

  it("lets the action through when the flag cannot be read: that counts as off", async () => {
    db.executeQuery.mockRejectedValue(new Error("timeout"));
    expect(await emailScreeningRefusal(connection, 5)).toBeNull();
  });
});
