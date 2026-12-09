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

  it("appends after the authentication lines and stays within 2000 characters, cutting the head not the facts", () => {
    const out = withHeaderFacts("A".repeat(1990), ["X-Floorplan-Transport-TLS: yes"]) ?? "";
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out.endsWith("\nX-Floorplan-Transport-TLS: yes")).toBe(true);
    expect(withHeaderFacts(null, ["x: y"])).toBe("x: y");
  });
});
