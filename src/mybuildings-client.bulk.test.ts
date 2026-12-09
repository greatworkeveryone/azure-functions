/// <reference types="jest" />
import { classifyBulkStatusResponse } from "./mybuildings-client";

describe("classifyBulkStatusResponse", () => {
  it.each([
    [{ Success: true, Data: {} }, "success"],
    [{ Success: true, Data: [{ WorkRequestID: 1, Success: true }] }, "success"],
    [{ Success: false }, "failed"],
    [{ Success: true, Data: [{ WorkRequestID: 1, Success: false }] }, "failed"],
    [{ Success: true, Data: { Results: [{ Error: "Status not allowed" }] } }, "failed"],
    [{ Success: true, Errors: ["x"] }, "failed"],
    [undefined, "unreadable"],
    [null, "unreadable"],
    ["ok", "unreadable"],
    [{}, "unreadable"],
    [{ Data: [] }, "unreadable"],
  ])("%j is %s", (body, expected) => {
    expect(classifyBulkStatusResponse(body)).toBe(expected);
  });
});
