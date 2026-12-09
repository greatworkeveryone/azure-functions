import { CH } from "./fixtures";
import { extractLinks, linkFacts, shownHost } from "./links";

describe("extractLinks", () => {
  it("reads an HTML anchor: its address and the words shown", () => {
    const [link] = extractLinks('<p>Pay at <a href="https://pay.example.com/x?id=1">www.acmeplumbing.com.au</a></p>');
    expect(link).toMatchObject({ host: "pay.example.com", text: "www.acmeplumbing.com.au", scheme: "https" });
  });
  it("reads the text form Exchange writes, with the address in angle brackets or brackets", () => {
    const links = extractLinks("Open the invoice <https://evil.example.net/a> or see Acme (https://acmeplumbing.com.au/help)");
    expect(links.map((l) => [l.text, l.host])).toEqual([
      ["Open the invoice", "evil.example.net"],
      ["or see Acme", "acmeplumbing.com.au"],
    ]);
  });
  it("reads markdown links and bare addresses once each", () => {
    const links = extractLinks("[Sign in](https://login.example.com/) and https://bare.example.org/path. Also www.plain.example.net");
    expect(links.map((l) => l.host).sort()).toEqual(["bare.example.org", "login.example.com", "www.plain.example.net"]);
  });
  it("de-obfuscates hxxp and [.]", () => {
    expect(extractLinks("hxxps://bad[.]example[.]com/x")[0].host).toBe("bad.example.com");
  });
  it("decodes entities in an href so &#104;ttp cannot hide a scheme", () => {
    expect(extractLinks('<a href="&#104;ttps://evil.example.net">x</a>')[0].host).toBe("evil.example.net");
  });
  it("normalises numeric hosts to a dotted IP, and sees the @ trick", () => {
    expect(linkFacts(extractLinks("http://3232235777/login")[0]).isIp).toBe(true);
    const at = extractLinks("https://randazzo.properties@evil.example.net/login")[0];
    expect(at.hasUserInfo).toBe(true);
    expect(at.host).toBe("evil.example.net");
  });
  it("keeps non-web schemes visible so a caller can refuse them", () => {
    expect(extractLinks('<a href="javascript:alert(1)">go</a>')[0].scheme).toBe("javascript");
    expect(extractLinks('<a href="data:text/html;base64,AAAA">go</a>')[0].scheme).toBe("data");
    expect(extractLinks('<a href=" java\tscript:alert(1)">go</a>')[0].scheme).not.toBe("");
  });
  it("flags hidden characters in the address itself", () => {
    expect(extractLinks(`https://pay${CH.zwsp}.example.com/`)[0].hiddenCharacters).toBe(true);
    expect(extractLinks(`https://example.com/${CH.rlo}fdp.exe`)[0].hiddenCharacters).toBe(true);
  });
  it("sees a punycode host, a shortener, and a mixed-script host", () => {
    expect(linkFacts(extractLinks("https://xn--80ak6aa92e.com/")[0]).punycode).toBe(true);
    expect(linkFacts(extractLinks("https://bit.ly/3abc")[0]).isShortener).toBe(true);
    expect(linkFacts(extractLinks(`https://r${CH.cyrillicA}ndazzo.properties/`)[0]).mixedScript).toBe(true);
  });
  it("is bounded: at most 60 links, and nothing for no body", () => {
    expect(extractLinks(Array.from({ length: 200 }, (_, i) => `https://h${i}.example.com/`).join(" "))).toHaveLength(60);
    expect(extractLinks(null)).toEqual([]);
  });
  it("never touches the network while reading", () => {
    const spy = jest.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("fetch called");
    });
    extractLinks('<a href="https://evil.example.net/x">x</a> https://bit.ly/a');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("shownHost", () => {
  it("finds the host a link's words claim", () => {
    expect(shownHost("www.randazzo.properties")).toBe("www.randazzo.properties");
    expect(shownHost("https://acmeplumbing.com.au/pay")).toBe("acmeplumbing.com.au");
    expect(shownHost("Pay now at secure.acme.com.au today")).toBe("secure.acme.com.au");
  });
  it("finds nothing in ordinary words, prices or abbreviations", () => {
    expect(shownHost("Click here")).toBeNull();
    expect(shownHost("View invoice 3.5 now")).toBeNull();
    expect(shownHost("e.g. this")).toBeNull();
    expect(shownHost(null)).toBeNull();
  });
});
