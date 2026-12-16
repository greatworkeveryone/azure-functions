/// <reference types="jest" />
jest.mock("../db", () => ({ ...jest.requireActual("../db"), executeQuery: jest.fn() }));

import { assetsHaveVersion, resetAssetVersionProbe, VERSION_REPROBE_MS } from "../assetRegisterSupport";

const { executeQuery } = require("../db") as { executeQuery: jest.Mock };
const conn = {} as never;

beforeEach(() => {
  resetAssetVersionProbe();
  executeQuery.mockReset();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("the Assets.Version probe", () => {
  it("does not ask again inside five minutes while the column is absent", async () => {
    executeQuery.mockResolvedValue([{ Len: null }]);
    expect(await assetsHaveVersion(conn, 1000)).toBe(false);
    expect(await assetsHaveVersion(conn, 1000 + VERSION_REPROBE_MS - 1)).toBe(false);
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it("notices the column once migration 224 is applied, without a restart", async () => {
    executeQuery.mockResolvedValueOnce([{ Len: null }]).mockResolvedValueOnce([{ Len: 8 }]);
    expect(await assetsHaveVersion(conn, 1000)).toBe(false);
    expect(await assetsHaveVersion(conn, 1000 + VERSION_REPROBE_MS)).toBe(true);
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });

  it("never asks again once the column is there", async () => {
    executeQuery.mockResolvedValue([{ Len: 8 }]);
    expect(await assetsHaveVersion(conn, 1000)).toBe(true);
    expect(await assetsHaveVersion(conn, 1000 + 10 * VERSION_REPROBE_MS)).toBe(true);
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });
});
