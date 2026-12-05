/// <reference types="jest" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Deploy-order guard (review B2). getKeys and getKeyDetail are the whole Keys register: if they read a
// table that no migration creates, production returns 500 until someone applies it. This checks only
// that every dbo.<Table> named in those two handlers is created by a numbered file in migrations/.
// It cannot know which migrations a given database has applied; that stays the RUNBOOK line at the top
// of 206 and 207 and the release checklist.
const root = join(__dirname, "..", "..");
const keysSource = readFileSync(join(root, "src", "functions", "keys.ts"), "utf8");

function handlerBody(name: string): string {
  const start = keysSource.indexOf(`async function ${name}(`);
  if (start < 0) throw new Error(`${name} not found in keys.ts`);
  const next = keysSource.slice(start + 1).search(/\nasync function |\napp\.http\(/);
  return keysSource.slice(start, next < 0 ? undefined : start + 1 + next);
}

const created = new Set<string>();
for (const file of readdirSync(join(root, "migrations")).filter((f) => /^\d+_.*\.sql$/.test(f))) {
  const sql = readFileSync(join(root, "migrations", file), "utf8").replace(/--[^\n]*/g, "");
  for (const m of sql.matchAll(/CREATE\s+TABLE\s+(?:\[?dbo\]?\.)?\[?(\w+)\]?/gi)) created.add(m[1].toLowerCase());
}

describe.each(["getKeys", "getKeyDetail"])("%s reads only tables a migration creates", (name) => {
  const tables = [...new Set([...handlerBody(name).matchAll(/\bdbo\.(\w+)/g)].map((m) => m[1]))];

  it("names at least the Keys table (the scan found the handler)", () => {
    expect(tables).toContain("Keys");
  });

  it.each(tables)("dbo.%s is created by a migration", (table) => {
    expect(created.has(table.toLowerCase())).toBe(true);
  });
});

// The history route (getKeyImports -> listKeyImports in store.ts) reads 207's and 208's tables.
describe("getKeyImports reads only tables a migration creates", () => {
  const store = readFileSync(join(root, "src", "keyImport", "store.ts"), "utf8");
  const start = store.indexOf("export async function listKeyImports");
  const body = store.slice(start, store.indexOf("\n}\n", start));
  const tables = [...new Set([...body.matchAll(/\bdbo\.(\w+)/g)].map((m) => m[1]))];

  it("includes the actions table (the scan found the function)", () => {
    expect(tables).toEqual(expect.arrayContaining(["KeyImports", "KeyImportItems", "KeyImportActions"]));
  });

  it.each(tables)("dbo.%s is created by a migration", (table) => {
    expect(created.has(table.toLowerCase())).toBe(true);
  });
});
