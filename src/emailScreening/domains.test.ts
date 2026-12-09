import { asciiHost, hasPunycode, hostScripts, isIpHost, isWithin, lookalikeOf, parseAddress, registrableDomain, skeleton, unicodeHost } from "./domains";
import { CH } from "./fixtures";

const KNOWN = ["randazzo.properties", "acmeplumbing.com.au", "smithelectrical.com.au"];

describe("parseAddress", () => {
  it("reads a bare address and a display-name form, lower case", () => {
    expect(parseAddress("Jane@Example.COM")).toEqual({ domain: "example.com", local: "jane" });
    expect(parseAddress('"Acme, Pty" <Accounts@Acme.com.au>')).toEqual({ domain: "acme.com.au", local: "accounts" });
  });
  it("removes invisible characters and a trailing dot, and refuses a non-address", () => {
    expect(parseAddress(`a@exa${CH.zwsp}mple.com.`)?.domain).toBe("example.com");
    expect(parseAddress("no at sign")).toBeNull();
    expect(parseAddress("a@")).toBeNull();
    expect(parseAddress(null)).toBeNull();
  });
});

describe("registrableDomain and isWithin", () => {
  it.each([
    ["mail.acmeplumbing.com.au", "acmeplumbing.com.au"],
    ["acmeplumbing.com.au", "acmeplumbing.com.au"],
    ["a.b.randazzo.properties", "randazzo.properties"],
    ["randazzo.properties.evil.com", "evil.com"],
    ["x.co.uk", "x.co.uk"],
  ])("%s is registered as %s", (host, expected) => expect(registrableDomain(host)).toBe(expected));

  it("treats a subdomain as within, and a longer name that merely ends the same way as not within", () => {
    expect(isWithin("mail.acmeplumbing.com.au", "acmeplumbing.com.au")).toBe(true);
    expect(isWithin("notacmeplumbing.com.au", "acmeplumbing.com.au")).toBe(false);
    expect(isWithin("acmeplumbing.com.au.evil.com", "acmeplumbing.com.au")).toBe(false);
  });
});

describe("punycode and scripts", () => {
  it("sees xn-- labels and shows the Unicode form", () => {
    const host = `r${CH.cyrillicA}ndazzo.properties`;
    expect(asciiHost(host)).toMatch(/^xn--/);
    expect(hasPunycode(host)).toBe(true);
    expect(unicodeHost(asciiHost(host))).toBe(host);
  });
  it("calls a name mixing Latin and Cyrillic mixed, and a pure Cyrillic one non-Latin only", () => {
    expect(hostScripts(`r${CH.cyrillicA}ndazzo.properties`)).toEqual({ mixed: true, nonLatin: true });
    expect(hostScripts("randazzo.properties")).toEqual({ mixed: false, nonLatin: false });
    expect(hostScripts("пример.рф")).toEqual({ mixed: false, nonLatin: true });
  });
  it("sees raw IP hosts", () => {
    expect(isIpHost("192.168.1.1")).toBe(true);
    expect(isIpHost("[::1]")).toBe(true);
    expect(isIpHost("example.com")).toBe(false);
  });
});

describe("skeleton", () => {
  it("folds look-alike letters, digits and rn/vv", () => {
    expect(skeleton("rnicrosoft")).toBe(skeleton("microsoft"));
    expect(skeleton("paypa1")).toBe(skeleton("paypal"));
    expect(skeleton(`m${CH.cyrillicO}ney`)).toBe(skeleton("money"));
  });
});

describe("lookalikeOf", () => {
  it("is null for a known domain, its subdomains, and unrelated names", () => {
    expect(lookalikeOf("acmeplumbing.com.au", KNOWN)).toBeNull();
    expect(lookalikeOf("mail.randazzo.properties", KNOWN)).toBeNull();
    expect(lookalikeOf("example.org", KNOWN)).toBeNull();
    expect(lookalikeOf("bigcorp-industries.com", KNOWN)).toBeNull();
  });
  it("catches a homoglyph with a Cyrillic letter (as punycode, as it arrives)", () => {
    expect(lookalikeOf(asciiHost(`acmeplumbing.com.au`.replace("a", CH.cyrillicA)), KNOWN)).toEqual({ kind: "homoglyph", of: "acmeplumbing.com.au" });
  });
  it("catches rn for m, digit 1 for l, and 0 for o", () => {
    expect(lookalikeOf("randazzo.propertles", KNOWN)?.kind).toBe("homoglyph");
    expect(lookalikeOf("acmep1umbing.com.au", KNOWN)?.kind).toBe("homoglyph");
    expect(lookalikeOf("sm1thelectrical.com.au", KNOWN)?.kind).toBe("homoglyph");
    expect(lookalikeOf("randazz0.properties", KNOWN)?.kind).toBe("homoglyph");
  });
  it("catches the known name sitting in front of someone else's domain", () => {
    expect(lookalikeOf("randazzo.properties.evil.com", KNOWN)).toEqual({ kind: "embedded_in_subdomains", of: "randazzo.properties" });
    expect(lookalikeOf("login.acmeplumbing.com.au.secure-pay.net", KNOWN)?.kind).toBe("embedded_in_subdomains");
  });
  it("catches the same name on another suffix, and one letter off", () => {
    expect(lookalikeOf("randazzo.com", KNOWN)?.kind).toBe("near_miss");
    expect(lookalikeOf("acmeplumbin.com.au", KNOWN)?.kind).toBe("near_miss");
    expect(lookalikeOf("smithelectricall.com.au", KNOWN)?.kind).toBe("near_miss");
  });
  it("catches the name inside a longer one", () => {
    expect(lookalikeOf("randazzoproperties-secure.com", KNOWN)).not.toBeNull();
    expect(lookalikeOf("randazzo-properties.com", KNOWN)?.kind).toBe("homoglyph");
    expect(lookalikeOf("acmeplumbing-invoices.com", KNOWN)?.kind).toBe("contains_name");
  });
});
