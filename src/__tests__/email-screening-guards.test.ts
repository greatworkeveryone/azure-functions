import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// U4 guards: inbound email screening can read an email and write its own result rows, and nothing else.
// It has no code path that sends, forwards, replies, calls a URL found in an email, fetches remote content
// or links, or writes outside dbo.EmailScreenings and dbo.EmailScreeningOverrides. These tests read the source:
//  1. the files that make up screening, followed through every import, reach no mail-sending, Graph, Teams,
//     MYOB, myBuildings, Planner or other outbound-capable module (the model endpoint, the database token
//     fetch and the caller-token key fetch are the only network calls, and are named);
//  2. every outbound-capable file in the app is on a reviewed list, so a new one fails here until reviewed;
//     the set reachable from the inbound mail pipeline is pinned the same way;
//  3. SQL in screening only INSERTs into its two append-only tables and reads;
//  4. the wording the owner asked for: no fetch, DNS or link lookup of any kind.
// A failure is a stop sign, not something to allowlist without a review.

const SRC = join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) return name === "__tests__" ? [] : sourceFiles(abs);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [abs] : [];
  });
}

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
const read = (abs: string): string => stripComments(readFileSync(abs, "utf8"));
const rel = (abs: string): string => relative(SRC, abs).split("\\").join("/");

function specifiers(text: string): string[] {
  return [...text.matchAll(/(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*|^import\s+)["']([^"']+)["']/gm)].map((m) => m[1]);
}

function resolveLocal(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(from), spec);
  for (const candidate of [`${base}.ts`, join(base, "index.ts")]) if (existsSync(candidate)) return candidate;
  return null;
}

/** Every local file reachable by import from the starting files, and every package they import. */
function closure(starts: readonly string[]): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of specifiers(read(file))) {
      const local = resolveLocal(file, spec);
      if (local) queue.push(local);
      else if (!spec.startsWith(".")) packages.add(spec);
    }
  }
  return { files, packages };
}

// What reaching the network looks like in source.
const OUTBOUND: RegExp[] = [
  /\bfetch\s*\(/,
  /from\s+["'](?:node:)?(?:https?|net|tls|dgram|dns|http2|child_process)["']/,
  /require\(\s*["'](?:node:)?(?:https?|net|tls|dgram|dns|http2|child_process)["']\s*\)/,
  /from\s+["'](?:nodemailer|axios|node-fetch|undici|got|@microsoft\/microsoft-graph-client)["']/,
  /\bsendMail\b/,
  /\bnew WebSocket\b/,
  /\bcreateRemoteJWKSet\b/,
];
const isOutboundCapable = (abs: string): boolean => OUTBOUND.some((pattern) => pattern.test(read(abs)));

const ALL_FILES = sourceFiles(SRC);
const outboundFiles = ALL_FILES.filter(isOutboundCapable).map(rel).sort();

// Every file in the app that can reach out, reviewed 10 Dec 2026. A new entry needs a review of what it sends and to whom.
const REVIEWED_OUTBOUND: Record<string, string> = {
  "access/clientIp.ts": "imports node:net only to parse an address (isIP); opens no connection",
  "ai/providers/openaiCompatible.ts": "the in-house model endpoint, from AI_BASE_URL only (https or a private address), redirects refused; the only network call screening makes beyond the database",
  "db.ts": "fetches the Azure AD token Azure SQL needs; the URL is fixed",
  "escalation/notifier.ts": "sends escalation emails through Graph, to people chosen by the escalation rules, on in-app events",
  "functions/parseEmails.ts": "calls the in-house mail reader (Toddler) at a configured address with the stored email; nothing in an email chooses the address",
  "functions/vacancies.ts": "fetches a configured address for vacancy images",
  "graph.ts": "Microsoft Graph: reads the mailbox; sends only when a person presses Send (disabled on staging)",
  "jwt.ts": "fetches Microsoft's published signing keys to verify a caller's token; fixed URL",
  "moneyGate.ts": "imports node:net only to parse an address; opens no connection",
  "mybuildings-client.ts": "myBuildings API, configured address, on in-app actions",
  "myob-api-log.ts": "MYOB API client, configured address, behind MYOB_WRITES_ENABLED and the CFO's agreement",
  "planner.ts": "Microsoft Planner via Graph, on in-app job events",
  "usage/aiCost.ts": "fetches a configured address for AI usage figures",
};

describe("every outbound-capable file in the app is reviewed", () => {
  it("matches the reviewed list exactly, so a new one fails until it is reviewed", () => {
    expect(outboundFiles).toEqual(Object.keys(REVIEWED_OUTBOUND).sort());
  });
});

// The files that are screening: its folder, its model purpose, its tone helpers, its header capture, its two routes and its timer.
const SCREENING_CORE = [
  ...sourceFiles(join(SRC, "emailScreening")),
  ...sourceFiles(join(SRC, "ai", "emailScreening")),
  join(SRC, "ai", "purposes", "emailScreeningTone.ts"),
  join(SRC, "email", "headerFacts.ts"),
];
const SCREENING_ENTRY = [join(SRC, "functions", "emailScreening.ts"), join(SRC, "functions", "emailScreeningTimer.ts")];

// Modules a screening file must never reach, whatever else is true of them.
const FORBIDDEN = [
  /^graph\.ts$/, /^email\/mail-sync\.ts$/, /^email\/director-requests\.ts$/, /^email\/director-emails\.ts$/, /^email\/feedback-email\.ts$/,
  /^mybuildings/, /^myob/, /^planner/, /^teams\//, /^alerts\//, /^comms\//, /^digest/, /^escalation\//, /^pdf\//, /^functions\/(?!emailScreening)/,
  /^usage\//, /^blob-storage\.ts$/, /^quote-decisions\.ts$/, /^functions\/emails\.ts$/,
];

// The only outbound-capable modules screening may reach, and why.
const ALLOWED_REACH = ["access/clientIp.ts", "ai/providers/openaiCompatible.ts", "db.ts", "jwt.ts"];
const ALLOWED_PACKAGES = new Set(["@azure/functions", "@sentry/node", "crypto", "jose", "node:crypto", "node:fs", "node:net", "node:path", "node:url", "tedious"]);

describe("screening cannot reach anything that sends or fetches", () => {
  const core = closure(SCREENING_CORE);
  const entry = closure([...SCREENING_CORE, ...SCREENING_ENTRY]);

  it("finds the files to check", () => {
    expect(SCREENING_CORE.length).toBeGreaterThan(20);
    expect([...core.files].map(rel)).toEqual(expect.arrayContaining(["emailScreening/run.ts", "ai/runAi.ts", "ai/providers/openaiCompatible.ts"]));
  });

  it.each([
    ["the screening code and everything it imports", core],
    ["the screening routes and timer as well", entry],
  ])("%s imports no mail-sending, Graph, Teams, MYOB, myBuildings, Planner or other handler module", (_label, found) => {
    const reached = [...found.files].map(rel).filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)));
    expect(reached).toEqual([]);
  });

  it.each([
    ["the screening code", core],
    ["the screening code and its routes and timer", entry],
  ])("%s reaches no outbound-capable module but the model endpoint, the database token, the key fetch and an address parser", (_label, found) => {
    const reached = [...found.files].map(rel).filter((file) => file in REVIEWED_OUTBOUND);
    expect(reached.sort()).toEqual(ALLOWED_REACH.filter((file) => reached.includes(file)).sort());
    for (const file of reached) expect(ALLOWED_REACH).toContain(file);
  });

  it("imports no packages beyond a short reviewed list (no HTTP client, mail library or DNS)", () => {
    expect([...entry.packages].filter((pkg) => !ALLOWED_PACKAGES.has(pkg))).toEqual([]);
  });

  // The walk above follows imports written as plain strings. An import whose path is computed
  // (import(name), require(name), import(`./${x}`)) would be invisible to it, so none may exist in
  // anything screening reaches.
  const computed = /\b(?:import|require)\(\s*(?!["'][^"'`]*["']\s*\))/;
  it("nothing screening reaches loads a module by a computed path", () => {
    const offenders = [...entry.files].filter((file) => computed.test(read(file))).map(rel);
    // The one reviewed case: the AI registry loads every file in ai/purposes by listing the folder.
    expect(offenders).toEqual(["ai/registry.ts"]);
  });

  it("the purpose files the registry loads by folder listing reach nothing forbidden either", () => {
    const purposes = closure(sourceFiles(join(SRC, "ai", "purposes")));
    const files = [...purposes.files].map(rel);
    expect(files.filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)))).toEqual([]);
    for (const file of files.filter((each) => each in REVIEWED_OUTBOUND)) expect(ALLOWED_REACH).toContain(file);
    expect([...purposes.files].filter((file) => computed.test(read(file))).map(rel).filter((file) => file !== "ai/registry.ts")).toEqual([]);
  });

  it("the screening files themselves hold no outbound primitive at all", () => {
    expect([...SCREENING_CORE, ...SCREENING_ENTRY].filter(isOutboundCapable).map(rel)).toEqual([]);
  });

  it("the model endpoint is the only network call the gateway makes, and screening names no URL of its own", () => {
    for (const file of [...SCREENING_CORE, ...SCREENING_ENTRY]) {
      expect(read(file)).not.toMatch(/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i);
    }
  });

  it("the routes and the timer send no email, Teams message or notification", () => {
    for (const file of [...SCREENING_CORE, ...SCREENING_ENTRY]) {
      expect(read(file)).not.toMatch(/\b(?:sendMail|sendEmail|sendNotification|createNotification|notifyUser|postMessage|teamsChannel)\s*\(|import[^;]*\b(?:notifier|teams|sendMail)\b/);
    }
  });
});

describe("the inbound mail pipeline's outbound reach is pinned", () => {
  // From the code that reads the mailbox, parses it and answers the Incoming page. A new outbound-capable
  // module reachable from here changes this set and fails the test until someone reviews it.
  const inbound = closure([join(SRC, "functions", "parseEmails.ts"), join(SRC, "functions", "emails.ts"), ...SCREENING_CORE, ...SCREENING_ENTRY]);
  const REACHABLE = [
    "access/clientIp.ts",
    "ai/providers/openaiCompatible.ts",
    "db.ts",
    "escalation/notifier.ts",
    "functions/parseEmails.ts",
    "graph.ts",
    "jwt.ts",
    "moneyGate.ts",
    "planner.ts",
  ];

  it("is exactly the reviewed set", () => {
    expect([...inbound.files].map(rel).filter((file) => file in REVIEWED_OUTBOUND).sort()).toEqual(REACHABLE);
  });

  it("does not include the MYOB, myBuildings, vacancy or usage clients", () => {
    const reached = [...inbound.files].map(rel);
    for (const bad of ["mybuildings-client.ts", "myob-api-log.ts", "functions/vacancies.ts", "usage/aiCost.ts"]) expect(reached).not.toContain(bad);
  });
});

// Writes: screening only INSERTs into its two tables. Reads are free.
const TABLE = String.raw`(?:dbo\.)?\[?EmailScreening(?:s|Overrides)\b`;
const WRITES: [string, RegExp][] = [
  ["UPDATE", new RegExp(String.raw`\bUPDATE\s+(?:TOP\s*\(\s*\d+\s*\)\s*)?${TABLE}`, "i")],
  ["UPDATE through an alias", new RegExp(String.raw`\bUPDATE\s+\w+\s+SET\b[\s\S]{0,600}?\bFROM\s+${TABLE}`, "i")],
  ["DELETE", new RegExp(String.raw`\bDELETE\s+(?:TOP\s*\(\s*\d+\s*\)\s*)?(?:FROM\s+)?${TABLE}`, "i")],
  ["DELETE through an alias", new RegExp(String.raw`\bDELETE\s+\w+\s+FROM\s+${TABLE}`, "i")],
  ["MERGE", new RegExp(String.raw`\bMERGE\s+(?:INTO\s+)?${TABLE}`, "i")],
  ["TRUNCATE", new RegExp(String.raw`\bTRUNCATE\s+TABLE\s+${TABLE}`, "i")],
  ["DROP", new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${TABLE}`, "i")],
  ["ALTER", new RegExp(String.raw`\bALTER\s+TABLE\s+${TABLE}`, "i")],
];
const ALLOWED_USE = /(?:INSERT\s+INTO|\bFROM|\bJOIN)\s+(?:dbo\.)?$/i;
const MENTION = /(?<![A-Za-z0-9_])(?:dbo\.)?\[?EmailScreening(?:s|Overrides)\b/g;

const writesIn = (text: string): string[] => WRITES.filter(([, pattern]) => pattern.test(stripComments(text))).map(([label]) => label);
const strayMentions = (text: string): string[] => {
  const code = stripComments(text);
  return [...code.matchAll(MENTION)].filter((hit) => !ALLOWED_USE.test(code.slice(Math.max(0, (hit.index ?? 0) - 40), hit.index))).map((hit) => hit[0]);
};
const SQL_WRITE = /\b(INSERT\s+INTO\s+(?:dbo\.)?\w+|UPDATE\s+(?:TOP\s*\(\s*\d+\s*\)\s*)?(?:dbo\.)?\w+|DELETE\s+(?:FROM\s+)?(?:dbo\.)?\w+|MERGE\s+(?:INTO\s+)?(?:dbo\.)?\w+|TRUNCATE\s+TABLE|DROP\s+|ALTER\s+TABLE)/gi;

describe("screening writes only to its own two append-only tables", () => {
  const files = [...SCREENING_CORE, ...SCREENING_ENTRY, join(SRC, "functions", "emails.ts")];

  it("no source updates, deletes, merges into, truncates, drops or alters them", () => {
    expect(ALL_FILES.flatMap((file) => writesIn(readFileSync(file, "utf8")).map((label) => `${rel(file)}: ${label}`))).toEqual([]);
  });

  it("every source names the tables only to INSERT INTO, or to read FROM or JOIN", () => {
    expect(ALL_FILES.flatMap((file) => strayMentions(readFileSync(file, "utf8")).map((hit) => `${rel(file)}: ${hit}`))).toEqual([]);
  });

  it("the only SQL writes anywhere in the screening files are INSERTs into those two tables", () => {
    const writes = files
      .filter((file) => !file.endsWith("emails.ts"))
      .flatMap((file) => [...read(file).matchAll(SQL_WRITE)].map((m) => `${rel(file)}: ${m[1].replace(/\s+/g, " ").toUpperCase()}`));
    expect(writes.sort()).toEqual([
      "emailScreening/store.ts: INSERT INTO DBO.EMAILSCREENINGOVERRIDES",
      "emailScreening/store.ts: INSERT INTO DBO.EMAILSCREENINGS",
    ]);
  });

  it("the gate call in emails.ts reads and refuses; it adds no write of its own to the three handlers", () => {
    const text = read(join(SRC, "functions", "emails.ts"));
    expect((text.match(/emailScreeningRefusal\(/g) ?? []).length).toBe(3);
    expect(text).not.toMatch(/EmailScreening/);
  });
});

describe("the scan, on crafted text", () => {
  it.each([
    ["an UPDATE", "UPDATE dbo.EmailScreenings SET Level = 'clear' WHERE ScreeningId = 1"],
    ["a DELETE", "DELETE FROM dbo.EmailScreeningOverrides WHERE OverrideId = 1"],
    ["an alias DELETE", "DELETE s FROM dbo.EmailScreenings s WHERE s.EmailId = 1"],
    ["a MERGE", "MERGE dbo.EmailScreenings AS t USING x ON 1=1"],
    ["a DROP", "DROP TABLE IF EXISTS dbo.EmailScreenings"],
    ["an ALTER", "ALTER TABLE dbo.EmailScreenings ADD Note NVARCHAR(10) NULL"],
  ])("flags %s", (_label, sql) => {
    expect(writesIn(sql)).not.toEqual([]);
  });
  it.each([
    ["an INSERT", "INSERT INTO dbo.EmailScreenings (EmailId) VALUES (@E)"],
    ["a SELECT", "SELECT 1 FROM dbo.EmailScreenings WHERE EmailId = @E"],
    ["a JOIN", "SELECT 1 FROM dbo.Emails e JOIN dbo.EmailScreenings s ON s.EmailId = e.EmailID"],
  ])("leaves %s alone", (_label, sql) => {
    expect(writesIn(sql)).toEqual([]);
    expect(strayMentions(sql)).toEqual([]);
  });
  it("sees an outbound primitive, and a forbidden import, when one is added", () => {
    expect(OUTBOUND.some((p) => p.test('await fetch("https://x.example/y")'))).toBe(true);
    expect(OUTBOUND.some((p) => p.test('import { sendMail } from "../graph";'))).toBe(true);
    expect(OUTBOUND.some((p) => p.test('import https from "node:https";'))).toBe(true);
    expect(FORBIDDEN.some((p) => p.test("graph.ts"))).toBe(true);
    expect(FORBIDDEN.some((p) => p.test("escalation/notifier.ts"))).toBe(true);
  });
});
