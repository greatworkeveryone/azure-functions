import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FINDING_CODES, TONE_LABELS } from "./types";
import { WORLD } from "./fixtures";
import { runRules } from "./rules";
import { toScreeningInput, toStored } from "./store";
import { FINDING_COPY } from "./copy";
import { AI_REFUSAL_CODES } from "../ai/types";

const MIGRATION = readFileSync(join(__dirname, "..", "..", "migrations", "213_email_screening.sql"), "utf8");
const widthOf = (table: string, column: string): number => {
  const body = MIGRATION.match(new RegExp(`CREATE TABLE dbo\\.${table} \\(([\\s\\S]*?)\\n  \\);`))?.[1] ?? "";
  const match = body.match(new RegExp(`\\n\\s+${column}\\s+(?:N?VARCHAR)\\((\\d+)\\)`));
  return Number(match?.[1]);
};

describe("every value written fits its column (jest mocks SQL, so this is checked here)", () => {
  it("Level, ToneStatus, ScreenedBy and ToneRefusal", () => {
    expect(Math.max(..."clear caution danger unscreened".split(" ").map((s) => s.length))).toBeLessThanOrEqual(widthOf("EmailScreenings", "Level"));
    expect(Math.max(..."ok unavailable skipped".split(" ").map((s) => s.length))).toBeLessThanOrEqual(widthOf("EmailScreenings", "ToneStatus"));
    expect(Math.max("timer".length, "gate".length)).toBeLessThanOrEqual(widthOf("EmailScreenings", "ScreenedBy"));
    expect(Math.max(...AI_REFUSAL_CODES.map((c) => c.length))).toBeLessThanOrEqual(widthOf("EmailScreenings", "ToneRefusal"));
  });
  it("RulesVersion, PromptVersion and the tone labels JSON", () => {
    expect("screening-rules@2".length).toBeLessThanOrEqual(widthOf("EmailScreenings", "RulesVersion"));
    expect("email_screening_tone@12".length).toBeLessThanOrEqual(widthOf("EmailScreenings", "PromptVersion"));
    expect(JSON.stringify(TONE_LABELS).length).toBeLessThanOrEqual(widthOf("EmailScreenings", "ToneLabels"));
  });
  it("the override's level, actor and reason are cut or checked to fit", () => {
    expect(widthOf("EmailScreeningOverrides", "ActorName")).toBe(160);
    expect(widthOf("EmailScreeningOverrides", "ActorOid")).toBe(64);
    expect(widthOf("EmailScreeningOverrides", "ActorRole")).toBe(40);
    expect(widthOf("EmailScreeningOverrides", "Reason")).toBe(500);
    expect("unscreened".length).toBeLessThanOrEqual(widthOf("EmailScreeningOverrides", "LevelAtOverride"));
  });
  it("has copy for every finding code, plain and ending in a full stop", () => {
    expect(Object.keys(FINDING_COPY).sort()).toEqual([...FINDING_CODES].sort());
    for (const copy of Object.values(FINDING_COPY)) {
      expect(copy.title).toMatch(/\.$/);
      expect(copy.advice).toMatch(/\.$/);
      expect(`${copy.title} ${copy.advice}`).not.toMatch(/\b(dmarc|spf|dkim|homoglyph|punycode|mfa|otp)\b/i);
    }
  });
});

describe("a body padded past the reading limit", () => {
  it("is flagged, and a bank-details change at the end is still read and ends up danger", () => {
    const ask = "Please note our bank details have changed. New account: BSB 062-000 Account 12345678.";
    const { input } = toScreeningInput({ Body: `${"padding ".repeat(40_000)}\n${ask}`, EmailID: 1, FromAddress: "accounts@acmeplumbing.com.au", Source: "graph", Subject: "s" });
    expect(input.bodyTruncated).toBe(true);
    const findings = runRules(input, WORLD).findings;
    expect(findings.find((f) => f.code === "screening_limit_reached")?.severity).toBe("danger");
    expect(findings.find((f) => f.code === "bank_details_change")?.severity).toBe("danger");
  });
});

describe("reading rows back", () => {
  it("parses a stored row and tolerates damaged JSON", () => {
    const row = { CreatedAt: new Date(), EmailId: 4, Findings: '[{"code":"link_raw_ip","detail":"1.2.3.4","severity":"danger"}]', Level: "danger", ScreeningId: 8, ToneLabels: '["urgency_pressure"]', ToneRefusal: null, ToneStatus: "ok" };
    expect(toStored(row)).toMatchObject({ emailId: 4, level: "danger", screeningId: 8, toneLabels: ["urgency_pressure"] });
    expect(toStored({ ...row, Findings: "{not json", ToneLabels: "x" })).toMatchObject({ findings: [], toneLabels: [] });
  });
  it("builds a screening input from an email row: attachment names, the reader's flag, bounded text", () => {
    const { input } = toScreeningInput({
      AIParsedData: JSON.stringify({ suspicious: true, suspicionReasons: ["free text a model wrote"] }),
      AttachmentBlobs: JSON.stringify([{ blobName: "a/b", fileName: "x.pdf" }, "emails/y/z.zip"]),
      AuthenticationResults: "a", Body: "b".repeat(300_000), EmailID: 1, FromAddress: "f", FromName: "n", SenderAuthenticated: 1, Source: "graph", Subject: "s",
    });
    expect(input.attachmentNames).toEqual(["x.pdf", "z.zip"]);
    expect(input.readerSuspicious).toBe(true);
    expect(input.senderAuthenticated).toBe(true);
    expect(input.body?.length).toBe(200_000);
    expect(input.bodyTruncated).toBe(true);
    expect(JSON.stringify(input)).not.toContain("free text a model wrote");
  });
});
