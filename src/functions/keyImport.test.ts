/// <reference types="jest" />
// previewKeyImport, bulkImportKeys, getKeyImports, undoKeyImport and redoKeyImport against a small
// in-memory stand-in for the tables they touch (there is no SQL Server in unit tests). The stand-in
// understands exactly the statements the handlers issue and enforces the unique rule, so the tests
// exercise the real code paths: what the preview promises, what the import does, and what undo and
// redo touch.
import type { HttpRequest, InvocationContext } from "@azure/functions";
import ExcelJS from "exceljs";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn(),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  createServiceConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn(),
}));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
  extractToken: jest.fn().mockReturnValue("tok"),
  oidFromToken: jest.fn().mockReturnValue("oid-1"),
  requireRole: jest.fn().mockResolvedValue(null),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: {} }),
}));
jest.mock("../blob-storage", () => ({ keyPhotoReadSasUrl: jest.fn(), uploadKeyPhotoBlob: jest.fn() }));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true }) }));

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status?: number; jsonBody?: any }>;
const db = require("../db") as { executeQuery: jest.Mock; beginTransaction: jest.Mock; rollbackTransaction: jest.Mock };
const auth = require("../auth") as { requireRole: jest.Mock };
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
require("./keys");
require("./previewKeyImport");
require("./getKeyImports");
require("./undoKeyImport");
require("./redoKeyImport");
const registered = (name: string): Handler =>
  (app.http.mock.calls.find((c: unknown[]) => c[0] === name)![1] as { handler: Handler }).handler;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const preview = registered("previewKeyImport");
const importKeys = registered("bulkImportKeys");
const history = registered("getKeyImports");
const undo = registered("undoKeyImport");
const redo = registered("redoKeyImport");

// ── The stand-in ─────────────────────────────────────────────────────────────
interface K { Id: number; BuildingId: number; KeyNumber: string; IsDeleted: boolean; Status: string; Version: number; ImportId: number | null; DeletedById?: string; Checkouts: number }
interface Item { ImportId: number; KeyId: number; VersionAtImport: number; UndoneAt: Date | null; UndoneVersion: number | null }
interface Imp { [field: string]: any }
let state: { keys: K[]; items: Item[]; imports: Imp[]; version: number; nextKey: number; nextImport: number };
let saved: string | null;
let writes: string[];
const fresh = () => {
  state = { keys: [], items: [], imports: [], version: 0, nextKey: 1, nextImport: 1 };
};
const BUILDINGS = [{ BuildingID: 1, BuildingName: "Tower" }, { BuildingID: 2, BuildingName: "Annex" }];
const bump = (k: K) => { k.Version = ++state.version; };
const clone = () => JSON.stringify(state);
const val = (params: { name: string; value: unknown }[], name: string) => params.find((p) => p.name === name)?.value;

function sql(text: string, params: { name: string; value: unknown }[] = []): unknown[] {
  const q = text.replace(/\s+/g, " ").trim();
  const isWrite = /^(INSERT|UPDATE|DELETE|MERGE)/i.test(q);
  if (isWrite) writes.push(q);
  if (/FROM dbo\.Buildings$/.test(q)) return BUILDINGS;
  if (/FROM dbo\.Tenants$/.test(q)) return [{ Id: 4, Name: "Acme Pty" }];
  if (/^SELECT Id, BuildingId, KeyNumber, IsDeleted FROM dbo\.Keys WHERE BuildingId IN/.test(q)) {
    const ids = params.map((p) => p.value);
    return state.keys.filter((k) => ids.includes(k.BuildingId));
  }
  if (/^SELECT TOP 1 Id, ImportedAt.*FileSha256/.test(q)) {
    const m = state.imports.filter((i) => i.FileSha256 === val(params, "Sha")).slice(-1);
    return m;
  }
  if (/^INSERT INTO dbo\.KeyImports/.test(q)) {
    const imp = { Id: state.nextImport++, FileName: val(params, "FileName"), FileSha256: val(params, "Sha"), RowCnt: val(params, "RowTotal"), CreatedCount: 0, SkippedCount: 0, ErrorCount: 0, ImportedByName: val(params, "ByName"), ImportedAt: new Date(), UndoneAt: null, UndoneByName: null, UndoneCount: null, RedoneAt: null, RedoneByName: null };
    state.imports.push(imp);
    return [{ Id: imp.Id }];
  }
  if (/^INSERT INTO dbo\.Keys/.test(q)) {
    const b = val(params, "BuildingId") as number;
    const n = String(val(params, "KeyNumber"));
    if (state.keys.some((k) => k.BuildingId === b && k.KeyNumber.toLowerCase() === n.toLowerCase())) {
      throw new Error("Violation of UNIQUE KEY constraint 'UQ_Keys_Building_KeyNumber'.");
    }
    const k: K = { Id: state.nextKey++, BuildingId: b, KeyNumber: n, IsDeleted: false, Status: "active", Version: 0, ImportId: val(params, "ImportId") as number, Checkouts: 0 };
    bump(k);
    state.keys.push(k);
    return [{ Id: k.Id }];
  }
  if (/^INSERT INTO dbo\.KeyImportItems/.test(q)) {
    const id = val(params, "ImportId") as number;
    for (const k of state.keys.filter((x) => x.ImportId === id)) state.items.push({ ImportId: id, KeyId: k.Id, VersionAtImport: k.Version, UndoneAt: null, UndoneVersion: null });
    return [];
  }
  if (/^UPDATE dbo\.KeyImports SET CreatedCount/.test(q)) {
    const i = state.imports.find((x) => x.Id === val(params, "ImportId"))!;
    Object.assign(i, { CreatedCount: val(params, "Created"), SkippedCount: val(params, "Skipped"), ErrorCount: val(params, "Errors") });
    return [];
  }
  if (/^SELECT TOP 200/.test(q)) return [...state.imports].reverse();
  if (/^SELECT UndoneAt, (RedoneAt, )?SYSUTCDATETIME/.test(q)) {
    const i = state.imports.find((x) => x.Id === val(params, "ImportId"));
    return i ? [{ UndoneAt: i.UndoneAt, RedoneAt: i.RedoneAt, Now: new Date() }] : [];
  }
  if (/^SELECT k\.Id AS KeyId/.test(q)) {
    const id = val(params, "ImportId");
    const undoing = /Checkouts/.test(q);
    return state.items
      .filter((i) => i.ImportId === id && (undoing || i.UndoneAt !== null))
      .map((i) => {
        const k = state.keys.find((x) => x.Id === i.KeyId)!;
        const want = undoing ? i.VersionAtImport : i.UndoneVersion;
        return { KeyId: k.Id, KeyNumber: k.KeyNumber, BuildingName: BUILDINGS.find((b) => b.BuildingID === k.BuildingId)!.BuildingName, IsDeleted: k.IsDeleted, Status: k.Status, SameVersion: k.Version === want ? 1 : 0, Checkouts: k.Checkouts };
      });
  }
  const ids = params.filter((p) => /^K\d+$/.test(p.name)).map((p) => p.value as number);
  if (/^UPDATE dbo\.Keys SET IsDeleted = 1/.test(q)) {
    for (const k of state.keys.filter((x) => ids.includes(x.Id) && !x.IsDeleted)) { k.IsDeleted = true; k.DeletedById = String(val(params, "ById")); bump(k); }
    return [];
  }
  if (/^UPDATE i SET UndoneAt/.test(q)) {
    for (const i of state.items.filter((x) => x.ImportId === val(params, "ImportId") && ids.includes(x.KeyId))) {
      i.UndoneAt = new Date();
      i.UndoneVersion = state.keys.find((k) => k.Id === i.KeyId)!.Version;
    }
    return [];
  }
  if (/^UPDATE dbo\.Keys SET IsDeleted = 0/.test(q)) {
    for (const k of state.keys.filter((x) => ids.includes(x.Id) && x.IsDeleted)) { k.IsDeleted = false; k.Status = "active"; bump(k); }
    return [];
  }
  if (/^UPDATE dbo\.KeyImports SET UndoneAt/.test(q)) {
    Object.assign(state.imports.find((x) => x.Id === val(params, "ImportId"))!, { UndoneAt: new Date(), UndoneByName: val(params, "ByName"), UndoneCount: val(params, "Count") });
    return [];
  }
  if (/^UPDATE dbo\.KeyImports SET RedoneAt/.test(q)) {
    Object.assign(state.imports.find((x) => x.Id === val(params, "ImportId"))!, { RedoneAt: new Date(), RedoneByName: val(params, "ByName") });
    return [];
  }
  throw new Error(`Unexpected SQL in test: ${q}`);
}

beforeEach(() => {
  jest.clearAllMocks();
  fresh();
  writes = [];
  saved = null;
  auth.requireRole.mockResolvedValue(null);
  db.executeQuery.mockImplementation(async (_c: unknown, text: string, params: { name: string; value: unknown }[]) => sql(text, params));
  db.beginTransaction.mockImplementation(async () => { saved = clone(); });
  db.rollbackTransaction.mockImplementation(async () => { if (saved) state = JSON.parse(saved, (k, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v)); });
});

// ── Helpers ──────────────────────────────────────────────────────────────────
const HEADERS = ["Item Type", "Building", "Key Number", "Level", "Description", "Tenancy Name"];
async function sheet(rows: string[][], fileName = "keys.xlsx", extra: Record<string, string> = {}, unique = ""): Promise<HttpRequest> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Keys");
  ws.addRow(HEADERS);
  for (const r of rows) ws.addRow(r);
  if (unique) wb.addWorksheet("_x").addRow([unique]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const f = new FormData();
  f.set("file", new File([buf], fileName));
  for (const [k, v] of Object.entries(extra)) f.set(k, v);
  return { formData: async () => f, headers: { get: () => null }, query: new URLSearchParams() } as unknown as HttpRequest;
}
const json = (b: unknown): HttpRequest => ({ headers: { get: () => null }, json: async () => b, query: new URLSearchParams() }) as unknown as HttpRequest;
const k = (n: string, building = "Tower"): string[] => ["key", building, n, "", "Door " + n, ""];
const seedKey = (buildingId: number, keyNumber: string, over: Partial<K> = {}): K => {
  const key: K = { Id: state.nextKey++, BuildingId: buildingId, KeyNumber: keyNumber, IsDeleted: false, Status: "active", Version: 0, ImportId: null, Checkouts: 0, ...over };
  bump(key);
  state.keys.push(key);
  return key;
};
const live = () => state.keys.filter((x) => !x.IsDeleted).map((x) => x.KeyNumber).sort();
const FILE = [k("N-1"), k("N-2"), k("EXT-001"), k("EXT.002"), k("N-1"), ["key", "Tower", "bad key", "", "x", ""]];

describe("previewKeyImport", () => {
  beforeEach(() => {
    seedKey(1, "EXT-001");
    seedKey(1, "EXT-002", { IsDeleted: true });
  });

  it("writes nothing: no INSERT, UPDATE or transaction", async () => {
    const res = await preview(await sheet(FILE), ctx);
    expect(res.status).toBe(200);
    expect(writes).toEqual([]);
    expect(db.beginTransaction).not.toHaveBeenCalled();
    expect(state.imports).toEqual([]);
  });

  it("says what will happen to each row, with figures", async () => {
    const res = await preview(await sheet(FILE), ctx);
    expect(res.jsonBody.counts).toEqual({ new: 2, exists: 1, similar: 1, repeated: 1, invalid: 1 });
    const by = Object.fromEntries(res.jsonBody.rows.map((r: any) => [r.row, r]));
    expect(by[4].status).toBe("exists");
    expect(by[4].existing).toMatchObject({ keyNumber: "EXT-001", archived: false });
    expect(by[5].status).toBe("similar");
    expect(by[5].existing).toMatchObject({ keyNumber: "EXT-002", archived: true });
    expect(by[6]).toMatchObject({ status: "repeated", repeatOfRow: 2 });
    expect(by[7].reason).toMatch(/Key number can only use/);
    expect(res.jsonBody.rows[0].create).toBeUndefined();
  });

  it("reports an earlier import of the same file, with who and when", async () => {
    const file = [k("P-1")];
    await importKeys(await sheet(file), ctx);
    const res = await preview(await sheet(file), ctx);
    expect(res.jsonBody.previousImport).toMatchObject({ importId: 1, importedByName: expect.any(String), undone: false });
    expect(res.jsonBody.previousImport.importedAt).toEqual(expect.any(String));
    expect((await preview(await sheet([k("P-2")]), ctx)).jsonBody.previousImport).toBeNull();
  });

  it("agrees with the import on every category for the same file", async () => {
    const req = () => sheet(FILE);
    const p = await preview(await req(), ctx);
    const i = await importKeys(await req(), ctx);
    expect(i.jsonBody.counts).toEqual(p.jsonBody.counts);
    const creates = p.jsonBody.rows.filter((r: any) => r.status === "new").map((r: any) => r.keyNumber);
    expect(live()).toEqual(["EXT-001", ...creates].sort());
    expect(i.jsonBody.created).toBe(creates.length);
    expect(i.jsonBody.duplicatesSkipped).toEqual([{ keyNumber: "EXT-001", buildingName: "Tower" }]);
    expect(i.jsonBody.errors).toEqual([expect.objectContaining({ row: 7 })]);
  });

  it.each([
    ["too large", async () => ({ formData: async () => { const f = new FormData(); f.set("file", Object.assign(new File(["x"], "k.xlsx"), {})); Object.defineProperty(f.get("file"), "size", { value: 11 * 1024 * 1024 }); return f; }, headers: { get: () => null } }) as unknown as HttpRequest, 413],
    ["missing", async () => ({ formData: async () => new FormData(), headers: { get: () => null } }) as unknown as HttpRequest, 400],
  ])("refuses a file that is %s before touching the database", async (_n, make, status) => {
    const res = await preview(await make(), ctx);
    expect(res.status).toBe(status);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("bulkImportKeys", () => {
  it("stamps every key with the import and records the import", async () => {
    const res = await importKeys(await sheet([k("A-1"), k("A-2")], "march.xlsx"), ctx);
    expect(res.jsonBody).toMatchObject({ created: 2, importId: 1 });
    expect(state.keys.map((x) => x.ImportId)).toEqual([1, 1]);
    expect(state.imports[0]).toMatchObject({ FileName: "march.xlsx", CreatedCount: 2, RowCnt: 2 });
    expect(state.items).toHaveLength(2);
  });

  it("a repeat of the same file adds nothing and records nothing", async () => {
    await importKeys(await sheet([k("A-1"), k("A-2")]), ctx);
    const before = JSON.stringify(state);
    writes = [];
    const res = await importKeys(await sheet([k("A-1"), k("A-2")]), ctx);
    expect(res.jsonBody).toMatchObject({ created: 0, importId: null });
    expect(res.jsonBody.duplicatesSkipped).toHaveLength(2);
    expect(writes).toEqual([]);
    expect(JSON.stringify(state)).toBe(before);
  });

  it("skips a row that looks like an existing key unless its row number is listed in includeRows", async () => {
    seedKey(1, "EXT-001");
    const file = [k("EXT.001"), k("N-9")];
    const plain = await importKeys(await sheet(file), ctx);
    expect(plain.jsonBody.created).toBe(1);
    expect(plain.jsonBody.skippedRows).toEqual([{ row: 2, reason: "similar" }]);
    expect(live()).toEqual(["EXT-001", "N-9"]);

    const ticked = await importKeys(await sheet(file, "keys.xlsx", { includeRows: "[2]" }), ctx);
    expect(ticked.jsonBody.created).toBe(1); // N-9 now exists; the ticked row is added
    expect(live()).toEqual(["EXT-001", "EXT.001", "N-9"]);
  });

  it("creates a row repeated inside the file once", async () => {
    const res = await importKeys(await sheet([k("R-1"), k("R-1"), k("r-1")]), ctx);
    expect(res.jsonBody.created).toBe(1);
    expect(res.jsonBody.skippedRows).toHaveLength(2);
  });

  it("a failure midway leaves nothing half-recorded: the import and its keys roll back together", async () => {
    const real = db.executeQuery.getMockImplementation()!;
    db.executeQuery.mockImplementation(async (c: unknown, text: string, p: any) => {
      if (/^\s*INSERT INTO dbo\.KeyImportItems/.test(text)) throw new Error("connection lost");
      return real(c, text, p);
    });
    const res = await importKeys(await sheet([k("A-1"), k("A-2")]), ctx);
    expect(res.status).toBe(500);
    expect(state.keys).toEqual([]);
    expect(state.imports).toEqual([]);
  });

  it("a row that loses a race to the unique rule is reported and does not fail the import", async () => {
    const real = db.executeQuery.getMockImplementation()!;
    let raced = false;
    db.executeQuery.mockImplementation(async (c: unknown, text: string, p: any) => {
      if (!raced && /^\s*INSERT INTO dbo\.Keys/.test(text) && p.find((x: any) => x.name === "KeyNumber").value === "A-1") {
        raced = true;
        seedKey(1, "A-1"); // someone else adds it between the check and the insert
      }
      return real(c, text, p);
    });
    const res = await importKeys(await sheet([k("A-1"), k("A-2")]), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({ created: 1, duplicatesSkipped: [{ keyNumber: "A-1", buildingName: "Tower" }] });
  });
});

describe("undoKeyImport and redoKeyImport", () => {
  const imported = async () => {
    await importKeys(await sheet([k("U-1"), k("U-2"), k("U-3"), k("U-4"), k("U-5")]), ctx);
    return state.keys.map((x) => x);
  };

  it("archives every untouched key, never deletes, and records who and when", async () => {
    await imported();
    const res = await undo(json({ importId: 1 }), ctx);
    expect(res.jsonBody).toMatchObject({ ok: true, archived: 5, leftAlone: [] });
    expect(state.keys).toHaveLength(5);
    expect(state.keys.every((x) => x.IsDeleted)).toBe(true);
    expect(state.imports[0]).toMatchObject({ UndoneCount: 5 });
    expect(state.imports[0].UndoneAt).toBeInstanceOf(Date);
    expect(writes.some((w) => /\bDELETE\s+FROM\b|\bTRUNCATE\b|\bDROP\b/i.test(w))).toBe(false);
  });

  it("never touches a key that was checked out, reported lost, edited or already archived, and says why", async () => {
    const keys = await imported();
    keys[0].Checkouts = 1;
    keys[1].Status = "lost"; bump(keys[1]);
    bump(keys[2]); // an edit
    keys[3].IsDeleted = true; bump(keys[3]); // archived by hand
    const before = keys.slice(0, 4).map((x) => JSON.stringify(x));
    const res = await undo(json({ importId: 1 }), ctx);
    expect(res.jsonBody.archived).toBe(1);
    expect(res.jsonBody.leftAlone.map((l: any) => [l.keyNumber, l.reason])).toEqual([
      ["U-1", "checked_out"], ["U-2", "lost"], ["U-3", "edited"], ["U-4", "archived"],
    ]);
    expect(keys.slice(0, 4).map((x) => JSON.stringify(x))).toEqual(before);
    expect(keys[4].IsDeleted).toBe(true);
  });

  it("refuses a second undo, and an unknown import", async () => {
    await imported();
    await undo(json({ importId: 1 }), ctx);
    writes = [];
    const again = await undo(json({ importId: 1 }), ctx);
    expect(again.status).toBe(409);
    expect(again.jsonBody.code).toBe("ALREADY_UNDONE");
    expect(writes).toEqual([]);
    expect((await undo(json({ importId: 99 }), ctx)).status).toBe(404);
  });

  it("undo then redo returns exactly the same set", async () => {
    await imported();
    const before = live();
    await undo(json({ importId: 1 }), ctx);
    expect(live()).toEqual([]);
    const res = await redo(json({ importId: 1 }), ctx);
    expect(res.jsonBody).toMatchObject({ ok: true, restored: 5, leftAlone: [] });
    expect(live()).toEqual(before);
    expect(state.imports[0].RedoneAt).toBeInstanceOf(Date);
  });

  it("redo restores only the keys undo archived, and only while they are as undo left them", async () => {
    const keys = await imported();
    keys[0].Checkouts = 1; // left alone by undo
    await undo(json({ importId: 1 }), ctx);
    bump(keys[1]); // changed after the undo
    const res = await redo(json({ importId: 1 }), ctx);
    expect(res.jsonBody.restored).toBe(3);
    expect(res.jsonBody.leftAlone.map((l: any) => l.keyNumber)).toEqual(["U-2"]);
    expect(keys[1].IsDeleted).toBe(true);
    expect(keys[0].IsDeleted).toBe(false);
  });

  it("refuses redo before an undo and a second redo", async () => {
    await imported();
    expect((await redo(json({ importId: 1 }), ctx)).jsonBody.code).toBe("NOT_UNDONE");
    await undo(json({ importId: 1 }), ctx);
    await redo(json({ importId: 1 }), ctx);
    expect((await redo(json({ importId: 1 }), ctx)).jsonBody.code).toBe("ALREADY_RESTORED");
    expect((await undo(json({ importId: 1 }), ctx)).status).toBe(409);
  });

  it("rejects a bad importId before touching the database", async () => {
    for (const body of [{}, { importId: "1" }, { importId: 0 }, { importId: 1.5 }]) {
      expect((await undo(json(body), ctx)).status).toBe(400);
      expect((await redo(json(body), ctx)).status).toBe(400);
    }
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("getKeyImports", () => {
  it("lists newest first with the undo state", async () => {
    await importKeys(await sheet([k("H-1")], "one.xlsx"), ctx);
    await importKeys(await sheet([k("H-2")], "two.xlsx"), ctx);
    await undo(json({ importId: 1 }), ctx);
    const res = await history({ headers: { get: () => null } } as unknown as HttpRequest, ctx);
    expect(res.jsonBody.imports.map((i: any) => [i.fileName, i.state, i.canUndo, i.canRedo])).toEqual([
      ["two.xlsx", "live", true, false],
      ["one.xlsx", "undone", false, true],
    ]);
  });
});

describe("roles: a refused role reads and writes nothing", () => {
  it.each([
    ["previewKeyImport", preview, () => sheet([k("Z-1")])],
    ["bulkImportKeys", importKeys, () => sheet([k("Z-1")])],
    ["getKeyImports", history, async () => json({})],
    ["undoKeyImport", undo, async () => json({ importId: 1 })],
    ["redoKeyImport", redo, async () => json({ importId: 1 })],
  ])("%s", async (_name, handler, make) => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "no" } });
    const res = await (handler as Handler)(await make(), ctx);
    expect(res.status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(db.beginTransaction).not.toHaveBeenCalled();
  });

  it("all five routes use the one allowlist: admin, director, facilities_manager (AppRole.FACILITIES_APPROVAL)", async () => {
    const { ACTION_ROLES } = require("../action-roles") as typeof import("../action-roles");
    const seen: unknown[] = [];
    auth.requireRole.mockImplementation(async (_r: unknown, roles: unknown) => { seen.push(roles); return { status: 403, jsonBody: {} }; });
    for (const [h, make] of [[preview, () => sheet([])], [importKeys, () => sheet([])], [history, async () => json({})], [undo, async () => json({})], [redo, async () => json({})]] as const) {
      await (h as Handler)(await make(), ctx);
    }
    for (const roles of seen) expect(roles).toEqual(ACTION_ROLES.bulkCreateKeys.gate);
    expect([...ACTION_ROLES.bulkCreateKeys.gate].sort()).toEqual(["admin", "director", "facilities_manager"]);
    expect(seen).toHaveLength(5);
  });
});
