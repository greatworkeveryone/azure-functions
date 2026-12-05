/// <reference types="jest" />
import { analyseKeyRows, countKeyRows, looseKeyNumber, rowsToCreate, type ExistingKey, type RawKeyRow } from "./analyse";
import { undoBlocker } from "./store";

const lookups = { buildings: new Map([["tower", 1], ["annex", 2]]), tenancies: new Map([["acme pty", 4]]) };
const row = (rowNum: number, keyNumber: string, extra: Record<string, string> = {}): RawKeyRow => ({
  rowNum,
  cells: { "Item Type": "key", Building: "Tower", "Key Number": keyNumber, Level: "", Description: "Door", ...extra },
});
const existing: ExistingKey[] = [
  { id: 1, buildingId: 1, keyNumber: "EXT-001", archived: false },
  { id: 2, buildingId: 1, keyNumber: "OLD-9", archived: true },
  { id: 3, buildingId: 2, keyNumber: "A1", archived: false },
];
const statusOf = (rows: RawKeyRow[]) => analyseKeyRows(rows, lookups, existing).map((r) => r.status);

describe("looseKeyNumber", () => {
  it("drops spaces, hyphens, dots, underscores, slashes and case, and nothing else", () => {
    expect(looseKeyNumber("EXT 001")).toBe("ext001");
    expect(looseKeyNumber("Ext.0-01")).toBe("ext001");
    expect(looseKeyNumber("L2_01/A")).toBe("l201a");
    expect(looseKeyNumber("A_1")).toBe(looseKeyNumber("A/1"));
    expect(looseKeyNumber("A_1")).toBe(looseKeyNumber("A1"));
  });
});

describe("analyseKeyRows", () => {
  it("sorts every row into exactly one status", () => {
    const results = analyseKeyRows(
      [row(2, "NEW-1"), row(3, "EXT-001"), row(4, "ext-001"), row(5, "EXT.001"), row(6, "OLD-9"), row(7, "NEW-1"), row(8, "B 1"), row(9, "A1", { Building: "Nowhere" })],
      lookups,
      existing,
    );
    expect(results.map((r) => [r.row, r.status])).toEqual([
      [2, "new"], [3, "exists"], [4, "exists"], [5, "similar"], [6, "exists"], [7, "repeated"], [8, "invalid"], [9, "invalid"],
    ]);
    expect(results[3].existing).toEqual({ id: 1, keyNumber: "EXT-001", archived: false });
    expect(results[4].existing).toEqual({ id: 2, keyNumber: "OLD-9", archived: true });
    expect(results[5].repeatOfRow).toBe(2);
    expect(results[6].reason).toMatch(/Key number can only use/);
    expect(results[7].reason).toBe('Building "Nowhere" not found');
  });

  it("matches within a building only", () => {
    expect(statusOf([row(2, "A1"), row(3, "A1", { Building: "Annex" })])).toEqual(["new", "exists"]);
  });

  it("flags a row that resembles an earlier row of the same file, and an exact repeat of that row as repeated", () => {
    const results = analyseKeyRows([row(2, "K-5"), row(3, "K.5"), row(4, "K.5")], lookups, []);
    expect(results.map((r) => r.status)).toEqual(["new", "similar", "repeated"]);
    expect(results[1].similarToRow).toBe(2);
  });

  it("counts, and creates new rows plus only the similar rows that were ticked", () => {
    const results = analyseKeyRows([row(2, "N1"), row(3, "EXT.001"), row(4, "EXT 001"), row(5, "EXT-001")], lookups, existing);
    expect(countKeyRows(results)).toEqual({ new: 1, exists: 1, similar: 1, repeated: 0, invalid: 1 });
    expect(rowsToCreate(results, new Set()).map((r) => r.row)).toEqual([2]);
    expect(rowsToCreate(results, new Set([3, 4, 5])).map((r) => r.row)).toEqual([2, 3]);
  });

  it("is deterministic: the same file gives the same answer", () => {
    const rows = [row(2, "N1"), row(3, "EXT.001"), row(4, "N1")];
    expect(analyseKeyRows(rows, lookups, existing)).toEqual(analyseKeyRows(rows, lookups, existing));
  });
});

describe("undoBlocker: untouched means all four of these hold", () => {
  const clean = { archived: false, status: "active", sameVersion: true, checkouts: 0 };
  it("lets an untouched key go", () => expect(undoBlocker(clean)).toBeNull());
  it.each([
    [{ archived: true }, "archived"],
    [{ status: "lost" }, "lost"],
    [{ checkouts: 1 }, "checked_out"],
    [{ sameVersion: false }, "edited"],
  ])("leaves a key alone when %p", (change, reason) => expect(undoBlocker({ ...clean, ...change })).toBe(reason));
});
