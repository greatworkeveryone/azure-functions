import { HttpRequest, type InvocationContext } from "@azure/functions";
import { AppRole } from "../auth";
import { executeQuery } from "../db";
import {
  AUDIT_NAME_SQL,
  AUDIT_UNION_SQL,
  fullAuditAccess,
  OPERATIONAL_AUDIT_ACTIONS,
  readableOperationalAudiences,
} from "../auditLog";
import { getAuditLog } from "./getAuditLog";
jest.mock("@azure/functions", () => ({
  ...jest.requireActual("@azure/functions"),
  app: { http: jest.fn() },
}));
let roles: string[] = [AppRole.FACILITIES_APPROVAL];
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: () => "token",
  requireRole: async (_r: unknown, allowed: string[]) =>
    jest.requireActual("../auth").rolesPassGate(roles, allowed) ? null : { status: 403 },
  rolesForRequest: async () => roles,
}));
jest.mock("../test-data", () => ({
  showTestParam: async () => ({
    name: "ShowTest",
    type: require("tedious").TYPES.Bit,
    value: false,
  }),
}));
jest.mock("../db", () => ({
  createRequestConnection: jest.fn(async () => ({})),
  closeConnection: jest.fn(),
  executeQuery: jest.fn(),
}));
const query = jest.mocked(executeQuery),
  context = { error: jest.fn() } as unknown as InvocationContext;
const req = (query = "") =>
  new HttpRequest({
    method: "GET",
    url: `http://localhost/api/getAuditLog${query}`,
  });
beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.FACILITIES_APPROVAL];
  query.mockImplementation(async (_c, sql) =>
    sql.includes("COUNT_BIG")
      ? [{ Total: 1 }]
      : [
          {
            AuditKey: "building:1",
            OccurredAt: new Date("2026-10-21T00:00:00Z"),
            ActorName: "Manager",
            Action: "building.details_changed",
            Area: "facilities",
            SubjectType: "building",
            SubjectId: "33532",
            BuildingId: 33532,
            JobId: null,
            Before: "secret financial payload",
            ActorOid: "private",
          },
        ],
  );
});
it.each([AppRole.USER, AppRole.FACILITIES, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL])(
  "rejects %s before querying",
  async (role) => {
    roles = [role];
    expect((await getAuditLog(req(), context)).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  },
);
it("binds Facilities scope on both records and count regardless of requested scope", async () => {
  const response = await getAuditLog(req("?scope=all&area=finance"), context);
  expect(response.status).toBe(200);
  expect((response.jsonBody as any).scope).toBe("facilities");
  for (const call of query.mock.calls)
    expect(call[2]).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Full", value: false })]),
    );
});
it.each([AppRole.CFO, AppRole.DIRECTOR, AppRole.ADMIN])(
  "allows the full audit scope for %s",
  async (role) => {
    roles = [role];
    expect((await getAuditLog(req(), context)).status).toBe(200);
    expect(query.mock.calls[0][2]).toContainEqual(expect.objectContaining({ name: "Full", value: true }));
  },
);
it("never returns raw snapshots, OIDs or free-text ledger reasons", async () => {
  const body = (await getAuditLog(req(), context)).jsonBody;
  expect(JSON.stringify(body)).not.toMatch(/secret financial payload|ActorOid|private/);
  expect((body as any).items[0]).toEqual(expect.objectContaining({ action: "building.details_changed" }));
});
it.each([
  "?page=0",
  "?buildingId=1%20OR%201=1",
  "?from=2026-02-30",
  "?from=2026-12-02&to=2026-12-01",
  "?format=csv",
  "?area=payroll",
  "?subjectType=job",
  "?subjectId=5",
  "?subjectType=job%27%20OR%201=1&subjectId=5",
  "?subjectType=Job&subjectId=5",
])("rejects malformed or unsupported filters %s", async (queryString) => {
  expect((await getAuditLog(req(queryString), context)).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
it("binds wildcard search literally and uses stable pagination for the same scoped feed", async () => {
  expect((await getAuditLog(req("?search=service_schedule&page=2"), context)).status).toBe(200);
  expect(query.mock.calls[0][2]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "Search",
        value: "%service\\_schedule%",
      }),
      expect.objectContaining({ name: "Offset", value: 50 }),
    ]),
  );
  expect(query.mock.calls[1][1]).toContain(AUDIT_UNION_SQL);
});
it("keeps unknown ledger actions, money and tenancy records out of the positive Facilities list", () => {
  expect(OPERATIONAL_AUDIT_ACTIONS).not.toContain("invoice.approve");
  expect(OPERATIONAL_AUDIT_ACTIONS).not.toContain("schedule.manual_edit");
  expect(AUDIT_UNION_SQL).toContain("l.FinancialImpact IS NULL");
  expect(AUDIT_UNION_SQL).toContain("l.TenantId IS NULL");
  expect(AUDIT_UNION_SQL).toContain("e.Domain='operational' AND e.Audience IN");
  expect(fullAuditAccess(["accounts_manager"])).toBe(false);
});
it("filters operational event entries by the same Audience predicate as canReadEvent", async () => {
  await getAuditLog(req(), context);
  const param = query.mock.calls[0][2]!.find((p) => p.name === "EventAudiences");
  expect(JSON.parse(param!.value as string)).toEqual(
    readableOperationalAudiences([AppRole.FACILITIES_APPROVAL]),
  );
  expect(AUDIT_UNION_SQL).toContain("e.Audience IN (SELECT [value] FROM OPENJSON(@EventAudiences))");
  expect(readableOperationalAudiences([AppRole.FACILITIES_APPROVAL])).toContain("operational_staff");
  expect(readableOperationalAudiences([AppRole.ACCOUNTS_APPROVAL])).toEqual([
    "accounts_managers",
    "accounts_team",
    "operational_staff",
  ]);
  expect(readableOperationalAudiences([AppRole.FACILITIES])).toEqual(["operational_staff"]);
  expect(readableOperationalAudiences([AppRole.USER])).toEqual([]);
});
describe("record names and search words", () => {
  it("returns each row's record name from the same two queries, however many rows", async () => {
    roles = [AppRole.DIRECTOR];
    query.mockImplementation(async (_c, sql) =>
      sql.includes("COUNT_BIG")
        ? [{ Total: 2 }]
        : [
            { AuditKey: "ledger:9", OccurredAt: new Date("2026-10-21T00:00:00Z"), ActorName: "Dee", Action: "quote.approve", Area: "finance", SubjectType: "quote", SubjectId: "12", BuildingId: 1, JobId: 7, SubjectName: "261013-QT-3", TenantId: null, TenantName: null },
            { AuditKey: "inspection:x", OccurredAt: new Date("2026-10-20T00:00:00Z"), ActorName: null, Action: "inspection.point_added", Area: "inspections", SubjectType: "inspection", SubjectId: "4", BuildingId: 1, JobId: null },
          ],
    );
    const body = (await getAuditLog(req(), context)).jsonBody as any;
    expect(query).toHaveBeenCalledTimes(2);
    expect(body.items[0]).toMatchObject({ subjectName: "261013-QT-3", jobId: 7 });
    expect(body.items[1]).toMatchObject({ actor: null, subjectName: null });
  });
  it("reads names for the fifty-row page only, and money and tenancy names for full scope only", () => {
    expect(AUDIT_NAME_SQL).toContain("FROM Paged p");
    for (const subject of ["quote", "invoice", "purchase_order", "tenancy"])
      expect(AUDIT_NAME_SQL).toContain(`@Full=1 AND p.SubjectType='${subject}'`);
    expect(AUDIT_NAME_SQL).not.toMatch(/Reason|Computed|FinancialImpact|\$\.amount/);
    expect(AUDIT_UNION_SQL).not.toContain("'Not recorded'");
  });
  it("searches the person and the action as the screen words it, not the raw code", async () => {
    await getAuditLog(req("?search=Quote%20approved"), context);
    const sql = query.mock.calls[0][1];
    expect(sql).toContain("ActorName LIKE @Search");
    expect(sql).toContain("ActionLabel LIKE @Search");
    expect(sql).not.toMatch(/\bAction LIKE @Search/);
    const names = query.mock.calls[0][2]!.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["ActionLabels", "ActionVerbs"]));
    expect(query.mock.calls[1][2]).toEqual(query.mock.calls[0][2]);
  });
  it("does not label the feed when nobody searches", async () => {
    await getAuditLog(req("?buildingId=5"), context);
    expect(query.mock.calls[0][1]).not.toContain("ActionLabels");
    expect(query.mock.calls[0][2]).toContainEqual(expect.objectContaining({ name: "Building", value: 5 }));
  });
});
describe("record filter", () => {
  it("binds the record as parameters and never puts it in the SQL text", async () => {
    await getAuditLog(req("?subjectType=tenancy&subjectId=44"), context);
    for (const call of query.mock.calls) {
      expect(call[1]).toContain("SubjectType=@SubjectType AND SubjectId=@SubjectId");
      expect(call[1]).not.toContain("44");
      expect(call[2]).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "SubjectType", value: "tenancy" }),
        expect.objectContaining({ name: "SubjectId", value: "44" }),
      ]));
    }
  });
  it("narrows the scoped feed and never changes what a Facilities reader may see", async () => {
    await getAuditLog(req("?subjectType=job&subjectId=7"), context);
    const sql = query.mock.calls[0][1];
    expect(sql).toContain(AUDIT_UNION_SQL);
    expect(query.mock.calls[0][2]).toContainEqual(expect.objectContaining({ name: "Full", value: false }));
    expect(sql).toContain("JobId=TRY_CONVERT(INT,@SubjectId)");
  });
  it("a Facilities reader asking for a money record gets the same scoped feed, which holds none", async () => {
    await getAuditLog(req("?subjectType=quote&subjectId=9"), context);
    expect(query.mock.calls[0][2]).toContainEqual(expect.objectContaining({ name: "Full", value: false }));
    expect(query.mock.calls[0][1]).toContain("l.FinancialImpact IS NULL");
  });
});
