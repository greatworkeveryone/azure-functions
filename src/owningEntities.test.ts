import { parseAbn, parseCompanyFileId, parseEntityId, parseEntityName, parseEntityVersion } from "./owningEntities";

describe("owning entity input", () => {
  it("trims and collapses names and refuses blank, long or control-character ones", () => {
    expect(parseEntityName("  Acme   Holdings  Pty Ltd ")).toBe("Acme Holdings Pty Ltd");
    expect(parseEntityName("   ")).toBeNull();
    expect(parseEntityName("x".repeat(241))).toBeNull();
    expect(parseEntityName("a\u0000b")).toBeNull();
    expect(parseEntityName(5)).toBeNull();
  });
  it("formats an ABN, treats blank as none and refuses anything else", () => {
    expect(parseAbn("51824753556")).toBe("51 824 753 556");
    expect(parseAbn("51 824 753 556")).toBe("51 824 753 556");
    expect(parseAbn("51-824-753-556")).toBe("51 824 753 556");
    expect(parseAbn("51 824 753 557")).toBeUndefined();
    expect(parseAbn("")).toBeNull();
    expect(parseAbn(undefined)).toBeNull();
    expect(parseAbn("1234")).toBeUndefined();
    expect(parseAbn("12 345 678 90a")).toBeUndefined();
    expect(parseAbn(12345678901)).toBeUndefined();
  });
  it("accepts plain ids, versions and company file ids only", () => {
    expect(parseEntityId(3)).toBe(3);
    expect(parseEntityId(0)).toBeNull();
    expect(parseEntityId("3")).toBeNull();
    expect(parseEntityVersion("00000000000007D1")).toBe("00000000000007d1");
    expect(parseEntityVersion("xyz")).toBeNull();
    expect(parseCompanyFileId("")).toBeNull();
    expect(parseCompanyFileId("abc-123_X")).toBe("abc-123_X");
    expect(parseCompanyFileId("a b'; --")).toBeUndefined();
  });
});
