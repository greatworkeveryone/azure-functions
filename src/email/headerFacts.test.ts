import { readAuthResults } from "../emailScreening/authResults";
import { headerFactLines, headerFactsEnabled, withHeaderFacts } from "./headerFacts";

const ON = { EMAIL_SCREENING_HEADERS: "true" } as NodeJS.ProcessEnv;
const h = (name: string, value: string) => ({ name, value });

describe("headerFactLines", () => {
  const headers = [
    h("Received", "from mail.example.com by EOP with ESMTPS (version=TLS1_2, cipher=X); Mon, 7 Dec 2026"),
    h("Received", "from x by y with SMTP"),
    h("Reply-To", '"Payments" <pay@other.example>, B <b@other.example>'),
    h("DKIM-Signature", "v=1; a=rsa-sha256; d=example.com; s=sel; b=abc"),
    h("DKIM-Signature", "v=1; d=Mailer.example.net; s=x"),
    h("Received-SPF", "Pass (protection.outlook.com: domain of example.com designates ...)"),
  ];

  it("writes nothing unless the switch is exactly true", () => {
    expect(headerFactLines(headers, {} as NodeJS.ProcessEnv)).toEqual([]);
    expect(headerFactLines(headers, { EMAIL_SCREENING_HEADERS: "1" } as NodeJS.ProcessEnv)).toEqual([]);
    expect(headerFactsEnabled({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("reads reply-to, DKIM domains, SPF and the topmost hop's encryption", () => {
    expect(headerFactLines(headers, ON)).toEqual([
      "X-Floorplan-Reply-To: pay@other.example, b@other.example",
      "X-Floorplan-DKIM-Domains: example.com mailer.example.net",
      "X-Floorplan-Received-SPF: pass",
      "X-Floorplan-Transport-TLS: yes",
    ]);
  });

  it("calls a plain SMTP top hop unencrypted and an absent one unknown (no line when no Received header)", () => {
    expect(headerFactLines([h("Received", "from a by b with SMTP; date")], ON)).toEqual(["X-Floorplan-Transport-TLS: no"]);
    expect(headerFactLines([h("Received", "from a by b; date")], ON)).toEqual(["X-Floorplan-Transport-TLS: unknown"]);
    expect(headerFactLines([], ON)).toEqual([]);
  });

  it("keeps printable ASCII only in what it writes", () => {
    const lines = headerFactLines([h("Reply-To", "a‮b@x.example")], ON);
    expect(lines[0]).toBe("X-Floorplan-Reply-To: ab@x.example");
  });
});

describe("withHeaderFacts", () => {
  it("returns the summary untouched when there are no lines", () => {
    expect(withHeaderFacts("a", [])).toBe("a");
    expect(withHeaderFacts(null, [])).toBeNull();
  });

  it("appends after the authentication lines and stays within 2000 characters, dropping the facts rather than the summary", () => {
    const summary = "A".repeat(1990);
    const out = withHeaderFacts(summary, ["X-Floorplan-Transport-TLS: yes"]) ?? "";
    expect(out).toBe(summary);
    expect(withHeaderFacts("a", ["X-Floorplan-Transport-TLS: yes"])).toBe("a\nX-Floorplan-Transport-TLS: yes");
    expect(withHeaderFacts(null, ["x: y"])).toBe("x: y");
  });

  it("never shortens the summary and keeps the extras to about 400 characters, whole lines only", () => {
    const summary = `Authentication-Results: spf=fail; dkim=fail; dmarc=fail action=oreject header.from=x.example\n${"B".repeat(1200)}`;
    const lines = ["X-Floorplan-Reply-To: " + "r".repeat(250), "X-Floorplan-DKIM-Domains: " + "d".repeat(250), "X-Floorplan-Received-SPF: pass", "X-Floorplan-Transport-TLS: yes"];
    const out = withHeaderFacts(summary, lines) ?? "";
    expect(out.startsWith(`${summary}\n`)).toBe(true);
    expect(out.length - summary.length).toBeLessThanOrEqual(401);
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out).not.toContain("d".repeat(250));
    expect(out).toContain("X-Floorplan-Received-SPF: pass");
  });
});

describe("forged DKIM-Signature headers", () => {
  const dmarcFail = "Authentication-Results: spf=fail smtp.mailfrom=x.example; dkim=fail; dmarc=fail action=oreject header.from=x.example";
  const forged = [
    h("DKIM-Signature", `v=1; d=${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.example; s=x`),
    h("DKIM-Signature", `v=1; d=${"z".repeat(5000)}; s=x`),
    h("DKIM-Signature", "v=1; d=bad_domain.example; s=x"),
    h("DKIM-Signature", "v=1; d=ok.example; s=x"),
    ...Array.from({ length: 200 }, (_, i) => h("DKIM-Signature", `v=1; d=pad${i}.example.com; s=x`)),
  ];

  it("drops over-long and invalid domains and caps how many it keeps", () => {
    const [line] = headerFactLines(forged, ON);
    expect(line).toMatch(/^X-Floorplan-DKIM-Domains: /);
    expect(line.length).toBeLessThanOrEqual(330);
    expect(line).not.toContain("zzzz");
    expect(line).not.toContain("bad_domain");
    expect(line).toContain("ok.example");
  });

  it("leaves a DMARC fail reading as a DMARC fail in the stored column", () => {
    const stored = withHeaderFacts(dmarcFail, headerFactLines([h("Reply-To", "a@x.example"), ...forged, h("Received", "from a by b with ESMTPS")], ON)) ?? "";
    expect(stored.split("\n")[0]).toBe(dmarcFail);
    expect(stored.length).toBeLessThanOrEqual(2000);
    expect(readAuthResults(stored).dmarc).toBe("fail");
  });

  it("keeps the whole summary even when it fills the column", () => {
    const long = `${dmarcFail}\n${"C".repeat(1900 - dmarcFail.length)}`;
    const stored = withHeaderFacts(long, headerFactLines(forged, ON)) ?? "";
    expect(stored.startsWith(long)).toBe(true);
    expect(readAuthResults(stored).dmarc).toBe("fail");
  });
});
