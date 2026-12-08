
describe("BL-10 volume helpers", () => {
  const { unexpectedChangeVolume, warnOnUnexpectedChangeVolume, keepStoredIfBlank } = require("./sync-helpers");
  it("keeps the stored value when the new one is blank", () => {
    expect(keepStoredIfBlank("  ", "Smith House")).toBe("Smith House");
    expect(keepStoredIfBlank(null, "Smith House")).toBe("Smith House");
    expect(keepStoredIfBlank("Smith Tower", "Smith House")).toBe("Smith Tower");
  });
  it("is quiet on a small change and loud on a large one", () => {
    expect(unexpectedChangeVolume(3, 10)).toBe(false);
    expect(unexpectedChangeVolume(19, 20)).toBe(false);
    expect(unexpectedChangeVolume(21, 100)).toBe(true);
    expect(unexpectedChangeVolume(10, 1000)).toBe(false);
  });
  it("logs the counts", () => {
    const warn = jest.fn();
    expect(warnOnUnexpectedChangeVolume({ warn }, "syncX", { changed: 50, inserted: 5, total: 100, updated: 45 })).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("changed 50 of 100"));
  });
});
